/**
 * 停复牌刷新与当日状态服务。
 *
 * 只负责：按日期刷新事件、快照对账、状态推导和清单查询。
 * 不注册定时器；刷新由页面/用户/增量前检查显式触发。
 */

import log from 'electron-log';
import type {
  MarketSuspensionItem,
  MarketSuspensionStatus,
  MarketSyncControlResult,
  SuspensionDataState,
} from '../../shared/types';
import { getMarketMeta, type MarketDatabase } from '../marketDatabase';
import {
  closeSuspensionEvent,
  getSuspensionMeta,
  listOpenSuspensionEvents,
  listSecurities,
  listSuspensionEvents,
  listTradingCalendar,
  setSuspensionMeta,
  upsertSuspensionEvents,
  type SuspensionEventRow,
} from './marketRepository';
import {
  clampRequestsPerSecond,
  createPacedRateLimiter,
  latestTradingDay,
  localTodayIso,
  nextTradingDay,
  previousTradingDay,
  type RateLimiter,
} from './marketSyncPolicy';
import {
  SUSPENSION_MAX_REFRESH_TRADING_DAYS,
  resolveRefreshDates,
} from './marketSuspensionPolicy';
import type {
  SuspensionProvider,
  SuspensionSnapshot,
} from './marketSuspensionProvider';

/** 判断某个事件在给定交易日是否处于停牌区间 [suspend_date, actual_resume_date) */
export function isSuspendedOn(event: SuspensionEventRow, date: string): boolean {
  if (event.suspendDate > date) {
    return false;
  }
  return event.actualResumeDate === null || event.actualResumeDate > date;
}

/** 停复牌数据状态：只有覆盖最新交易日且最近刷新无错时才为 ok */
export function resolveSuspensionDataState(
  meta: { syncedThrough: string | null; syncedAt: number | null; lastError: string | null },
  latestTradeDate: string | null
): SuspensionDataState {
  if (latestTradeDate === null || meta.syncedThrough === null || meta.syncedAt === null) {
    return 'unavailable';
  }
  if (meta.lastError !== null || meta.syncedThrough < latestTradeDate) {
    return 'stale';
  }
  return 'ok';
}

/** 将停牌事件转换为页面清单项；名称从证券主数据补全 */
function toItem(event: SuspensionEventRow, name: string): MarketSuspensionItem {
  return {
    stockCode: event.stockCode,
    stockName: name,
    suspendDate: event.suspendDate,
    expectedResumeDate: event.expectedResumeDate,
    actualResumeDate: event.actualResumeDate,
    reason: event.reason,
  };
}

/** 停复牌服务对同步服务的只读快照 */
export interface SuspensionSnapshotView {
  events: SuspensionEventRow[];
  dataState: SuspensionDataState;
  updatedAt: string | null;
}

/** 停复牌服务接口 */
export interface MarketSuspensionService {
  /** 有界刷新；single-flight；失败不阻塞行情同步 */
  refresh(latestTradeDate?: string): Promise<MarketSyncControlResult>;
  /** 读取本地快照，不发网络请求 */
  getStatus(latestTradeDate?: string): MarketSuspensionStatus;
  /** 供缺失分类使用的事件与新鲜度 */
  getSnapshot(latestTradeDate: string): SuspensionSnapshotView;
  /** 当前是否存在刷新请求 */
  isRefreshing(): boolean;
}

export interface MarketSuspensionDeps {
  db: MarketDatabase;
  provider: SuspensionProvider;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  requestsPerSecond?: number;
}

/** 把 epoch 秒转为 ISO 字符串 */
function isoFromSeconds(value: number | null): string | null {
  if (value === null) {
    return null;
  }
  return new Date(value * 1000).toISOString();
}

/**
 * 创建停复牌服务。
 *
 * 快照对账只在 provider.snapshotMode === 'snapshot' 且响应完整时关闭缺席事件；
 * incremental 数据源保留事件，等待明确复牌日或首根有效日线。
 */
export function createMarketSuspensionService(
  deps: MarketSuspensionDeps
): MarketSuspensionService {
  const db = deps.db;
  const now = deps.now ?? (() => Date.now());
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const nowSec = (): number => Math.floor(now() / 1000);

  let refreshPromise: Promise<MarketSyncControlResult> | null = null;
  let limiter: RateLimiter | null = null;

  const getLimiter = (): RateLimiter => {
    if (limiter) {
      return limiter;
    }
    const configured = getMarketMeta('sync_rps', db);
    const rps = clampRequestsPerSecond(
      deps.requestsPerSecond ?? (configured === null ? undefined : Number(configured))
    );
    limiter = createPacedRateLimiter({
      intervalMs: Math.floor(1000 / rps),
      now,
      sleep,
    });
    return limiter;
  };

  const getLatestTradeDate = (): string | null => {
    const calendar = listTradingCalendar(db);
    return latestTradingDay(calendar, localTodayIso(now()));
  };

  const getSnapshot = (latestTradeDate: string): SuspensionSnapshotView => {
    const meta = getSuspensionMeta(db);
    const dataState = resolveSuspensionDataState(meta, latestTradeDate);
    return {
      events: listSuspensionEvents(db),
      dataState,
      updatedAt: isoFromSeconds(meta.syncedAt),
    };
  };

  const getStatus = (requestedLatest?: string): MarketSuspensionStatus => {
    const calendar = listTradingCalendar(db);
    const latest =
      requestedLatest ?? latestTradingDay(calendar, localTodayIso(now()));
    if (!latest) {
      return {
        latestTradeDate: null,
        suspendedCount: 0,
        newlySuspendedCount: 0,
        resumedCount: 0,
        suspended: [],
        resumed: [],
        dataState: 'unavailable',
        updatedAt: null,
      };
    }

    const snapshot = getSnapshot(latest);
    const previous = previousTradingDay(calendar, latest);
    const names = new Map(
      listSecurities(db, { activeOnly: true }).map(security => [security.code, security.name])
    );

    /** 同一股票若有多条重叠事件，只保留最早的一条，避免清单重复 */
    const activeLatest = new Map<string, SuspensionEventRow>();
    for (const event of snapshot.events) {
      if (!names.has(event.stockCode) || !isSuspendedOn(event, latest)) {
        continue;
      }
      const existing = activeLatest.get(event.stockCode);
      if (!existing || event.suspendDate < existing.suspendDate) {
        activeLatest.set(event.stockCode, event);
      }
    }

    const suspended: MarketSuspensionItem[] = [];
    let newlySuspendedCount = 0;
    for (const event of Array.from(activeLatest.values())) {
      suspended.push(toItem(event, names.get(event.stockCode) ?? event.stockCode));
      const wasSuspended = previous !== null && isSuspendedOn(event, previous);
      if (!wasSuspended) {
        newlySuspendedCount += 1;
      }
    }
    suspended.sort((left, right) => left.stockCode.localeCompare(right.stockCode));

    const resumedMap = new Map<string, SuspensionEventRow>();
    for (const event of snapshot.events) {
      if (!names.has(event.stockCode) || event.actualResumeDate !== latest) {
        continue;
      }
      if (previous !== null && !isSuspendedOn(event, previous)) {
        continue;
      }
      if (!resumedMap.has(event.stockCode)) {
        resumedMap.set(event.stockCode, event);
      }
    }
    const resumed: MarketSuspensionItem[] = Array.from(resumedMap.values())
      .map(event => toItem(event, names.get(event.stockCode) ?? event.stockCode))
      .sort((left, right) => left.stockCode.localeCompare(right.stockCode));

    return {
      latestTradeDate: latest,
      suspendedCount: suspended.length,
      newlySuspendedCount,
      resumedCount: resumed.length,
      suspended,
      resumed,
      dataState: snapshot.dataState,
      updatedAt: snapshot.updatedAt,
    };
  };

  const doRefresh = async (requestedLatest?: string): Promise<MarketSyncControlResult> => {
    const calendar = listTradingCalendar(db);
    const latest =
      requestedLatest ?? latestTradingDay(calendar, localTodayIso(now()));
    if (!latest) {
      return { success: false, error: '交易日历为空，无法刷新停复牌数据' };
    }

    const meta = getSuspensionMeta(db);
    const dates = resolveRefreshDates(
      calendar,
      latest,
      meta.syncedThrough,
      undefined,
      SUSPENSION_MAX_REFRESH_TRADING_DAYS
    );
    if (dates.length === 0) {
      return { success: true };
    }

    let lastSuccess = meta.syncedThrough;
    let latestSnapshot: SuspensionSnapshot | null = null;

    try {
      for (const date of dates) {
        await getLimiter().acquire();
        const snapshot = await deps.provider.fetchByDate(date);
        if (!snapshot.complete) {
          throw new Error(`停复牌快照不完整: ${date}`);
        }
        // 东财“停牌截止时间”是最后一个停牌日（含），实际复牌日取其后首个交易日。
        // 若数据源直接给出 ACTUAL_RESUME_DATE，则优先使用该明确复牌日。
        const normalizedEvents = snapshot.events.map(event => {
          if (event.actualResumeDate !== null) {
            return event;
          }
          if (event.lastSuspendedDate && event.lastSuspendedDate <= date) {
            const actual = nextTradingDay(calendar, event.lastSuspendedDate);
            if (actual !== null && actual >= event.suspendDate) {
              return { ...event, actualResumeDate: actual };
            }
          }
          return event;
        });
        upsertSuspensionEvents(db, normalizedEvents, deps.provider.id, nowSec());
        if (date === latest) {
          latestSnapshot = { events: normalizedEvents, complete: snapshot.complete };
        }
        lastSuccess = date;
        setSuspensionMeta(db, {
          syncedThrough: lastSuccess,
          syncedAt: nowSec(),
          lastError: null,
        });
      }

      // 只有全量快照模式才允许用“最新快照中缺席”关闭事件。
      // incremental 模式必须等待明确复牌日或首根有效日线。
      if (deps.provider.snapshotMode === 'snapshot' && latestSnapshot !== null) {
        const activeCodes = new Set(latestSnapshot.events.map(event => event.code));
        for (const event of listOpenSuspensionEvents(db)) {
          if (event.suspendDate <= latest && !activeCodes.has(event.stockCode)) {
            closeSuspensionEvent(db, event.stockCode, event.suspendDate, latest, nowSec());
          }
        }
      }

      setSuspensionMeta(db, {
        syncedThrough: lastSuccess,
        syncedAt: nowSec(),
        lastError: null,
      });
      log.info(
        `停复牌刷新完成: ${dates.length} 个交易日, 截至 ${lastSuccess ?? latest}, 最新快照 ${latestSnapshot?.events.length ?? 0} 条`
      );
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setSuspensionMeta(db, {
        syncedThrough: lastSuccess,
        lastError: message,
      });
      log.warn(`停复牌刷新失败: ${message}`);
      return { success: false, error: message };
    }
  };

  return {
    refresh(latestTradeDate?: string): Promise<MarketSyncControlResult> {
      if (refreshPromise) {
        return refreshPromise;
      }
      refreshPromise = doRefresh(latestTradeDate).finally(() => {
        refreshPromise = null;
      });
      return refreshPromise;
    },

    getStatus,

    getSnapshot,

    isRefreshing(): boolean {
      return refreshPromise !== null;
    },
  };
}

/** 供同步服务使用的无停牌能力兜底 */
export function createUnavailableSuspensionService(): MarketSuspensionService {
  return {
    async refresh(): Promise<MarketSyncControlResult> {
      return { success: false, error: '停复牌数据源未启用' };
    },
    getStatus(): MarketSuspensionStatus {
      return {
        latestTradeDate: null,
        suspendedCount: 0,
        newlySuspendedCount: 0,
        resumedCount: 0,
        suspended: [],
        resumed: [],
        dataState: 'unavailable',
        updatedAt: null,
      };
    },
    getSnapshot(): SuspensionSnapshotView {
      return { events: [], dataState: 'unavailable', updatedAt: null };
    },
    isRefreshing(): boolean {
      return false;
    },
  };
}
