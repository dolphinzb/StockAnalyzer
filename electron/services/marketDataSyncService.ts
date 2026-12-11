/**
 * 全市场行情库同步服务
 *
 * 职责：
 * - 任务生成：全量回填任务（证券 × raw/qfq/hfq）与手动增量补跑任务
 * - 调度执行：动态工作池（并发默认 10 / 上限 15）+ 最小间隔匀速限流（默认 333ms / 3 req/s）
 * - 失败处理：最多 3 次自动重试，指数退避 + 抖动 + Retry-After，超限置 failed
 * - 断点续跑：任务持久化在 sync_state，重启后 running → pending，控制状态 idle，不自动继续
 * - 写入：原始日线 UPSERT、因子全量/局部刷新、周/月派生重建、质量异常记录
 *
 * 本服务不注册任何每日自动调度器：全量回填与增量更新都只能由管理页面显式触发。
 */

import log from 'electron-log';
import { getMarketDb, exportMarketSnapshot, getMarketMeta, setMarketMeta, type MarketDatabase } from '../marketDatabase';
import type {
  MarketCalendarRefreshResult,
  MarketDataKind,
  MarketFailedTask,
  MarketKlineUpdateEvent,
  MarketKlineUpdateFailure,
  MarketKlineUpdateRequest,
  MarketKlineUpdateResult,
  MarketKlineUpdateStepUpdate,
  MarketPendingTaskItem,
  MarketSuspensionStatus,
  MarketSyncControlResult,
  MarketSyncMode,
  SecuritiesRefreshResult,
  SecuritiesRefreshStepUpdate,
  MarketSyncState,
  MarketSyncStatus,
} from '../../shared/types';
import {
  claimNextTask,
  closeSuspensionEventsForBars,
  countDailyTasks,
  countSecurities,
  countTasks,
  countUnfinishedDailyTasks,
  getSecurity,
  getSuspensionEventsRevision,
  getSyncStateRevision,
  getTask,
  hasRawBarAfter,
  insertPendingTasks,
  insertQualityIssues,
  lastFailedError,
  listAdvancedBreakpointTasks,
  listFailedTasks,
  listSecurities,
  listStalledRawDailyTasks,
  markPendingDailyTasksSuccessExcept,
  markTaskRetry,
  markTaskSuccess,
  marketLevelTasks,
  nextScheduledRetryAt,
  readAdjustFactorOnOrBefore,
  readAdjustFactorsInRange,
  readDailyRaw,
  readLastRawDateBefore,
  readLastRawDatesBefore,
  readLatestAdjustFactor,
  rebuildDerivedPeriods,
  repairTaskBreakpoint,
  replaceAdjustFactors,
  resetFailedTasks,
  resetInterruptedTasks,
  resetTasksForStocks,
  setTasksPending,
  summarizeIncrementalTasks,
  upsertAdjustFactors,
  upsertDailyRaw,
  type MarketDailyRawRow,
  type MarketFactorRow,
  type MarketIncrementalSummary,
  type MarketSecurityRow,
  type MarketTaskCounts,
  type MarketTaskRow,
} from './marketRepository';
import {
  buildGapIssues,
  detectDuplicateDates,
  detectFactorInvalid,
  detectGap,
  detectOhlcInvalid,
  detectPriceJump,
  detectStale,
  GAP_ISSUE_LIMIT,
  GAP_REASON_BOTH_MISSING,
  GAP_REASON_SOURCE_MISSING,
  type MarketQualityIssue,
} from './marketQuality';
import {
  createEastmoneyGapNavigator,
  type GapNavigator,
} from './marketGapNavigator';
import type { MarketDailyBar } from './marketPeriod';
import {
  BACKFILL_START_DATE,
  buildTaskKey,
  clampConcurrency,
  clampRequestsPerSecond,
  computeNextRetryAt,
  createPacedRateLimiter,
  DAILY_KINDS,
  intervalMsForRps,
  isoToYmd,
  latestTradingDay,
  localTodayIso,
  MARKET_LEVEL_KINDS,
  MAX_AUTO_RETRIES,
  nextTradingDay,
  parseRetryAfter,
  previousTradingDay,
  runWorkerPool,
  SOHU_BATCH_ENABLED,
  SOHU_BATCH_MAX_RETRIES,
  buildSohuBatchPlans,
  ymdToIso,
  type RateLimiter,
  type SohuBatchPlan,
  type SohuBatchTaskInput,
} from './marketSyncPolicy';
import {
  syncSecuritiesUniverse,
  syncTradingCalendar,
  type MarketHttpFetch,
  type UniverseScope,
} from './marketUniverseService';
import { createMarketSdkClient, toSdkCode, type MarketKlineItem, type MarketSdkLike } from './marketSdkClient';
import { createSohuKlineClient } from './sohuKlineClient';
import { deriveSohuFactors, type SohuFactorSet } from './sohuAdjustment';
import {
  createMarketSuspensionService,
  createUnavailableSuspensionService,
  type MarketSuspensionService,
  type SuspensionSnapshotView,
} from './marketSuspensionService';
import { createEastmoneySuspensionProvider } from './marketSuspensionProvider';
import {
  getTradingCalendarCached,
  invalidateTradingCalendarCache,
} from './tradingCalendarCache';
import {
  buildSuspensionIntervals,
  isTailCovered,
  type SuspensionInterval,
  type SuspensionIntervalSource,
} from './marketSuspensionPolicy';

/** 原始日线数据源标识 */
export const DAILY_RAW_SOURCE = 'sohu_hisHq';
/** 复权事件判定的兜底最小相对阈值（低于此变化无法与舍入噪声区分） */
const MIN_CORPORATE_ACTION_DELTA = 1e-4;

/** 日线任务写入行（保留数据源口径的涨跌与振幅字段） */
export type DailyBarRow = MarketDailyBar & {
  amplitude: number | null;
  changePercent: number | null;
  changeAmount: number | null;
};

/** 相邻交易日的后复权因子采样点（用于判断区间内是否发生除权除息） */
export interface HfqFactorPoint {
  tradeDate: string;
  /** 当日不复权收盘价 */
  rawClose: number;
  /** 当日后复权因子 = hfq_close / raw_close */
  hfqFactor: number;
}

/**
 * 判断两个相邻交易点之间是否发生了除权除息（后复权因子发生跳变）
 *
 * 无事件时 `hfq_factor` 在同一周期内是常数，相邻日期的差异只来自复权价与原始价
 * 两位小数的舍入；因此阈值取「舍入噪声上限 × 3」，并随股价自动缩放：
 * 低价股噪声更大、阈值更高，高价股能识别更小的分红送转。
 *
 * 局限：小于舍入噪声的极小额分红（通常对应前复权 <0.1% 的变化）无法识别，
 * 但其影响低于数据源自身精度，不触发全历史重算。
 */
export function isHfqFactorJump(previous: HfqFactorPoint, next: HfqFactorPoint): boolean {
  const values = [previous.rawClose, next.rawClose, previous.hfqFactor, next.hfqFactor];
  if (values.some(value => !Number.isFinite(value) || value <= 0)) {
    return false;
  }
  const previousHfqClose = previous.rawClose * previous.hfqFactor;
  const nextHfqClose = next.rawClose * next.hfqFactor;
  // 两端各两个两位小数价格，单点舍入误差上限 = 0.005 / 价格
  const roundingNoise =
    0.005 *
    (1 / previous.rawClose +
      1 / previousHfqClose +
      1 / next.rawClose +
      1 / nextHfqClose);
  const threshold = Math.max(roundingNoise * 3, MIN_CORPORATE_ACTION_DELTA);
  return Math.abs(next.hfqFactor / previous.hfqFactor - 1) > threshold;
}

/**
 * 判断区间内是否发生除权除息（相邻点按日期升序传入）
 */
export function detectCorporateAction(points: readonly HfqFactorPoint[]): boolean {
  for (let index = 1; index < points.length; index += 1) {
    if (isHfqFactorJump(points[index - 1], points[index])) {
      return true;
    }
  }
  return false;
}

/** 同步服务依赖（测试可全部注入） */
export interface MarketSyncDeps {
  db: MarketDatabase;
  sdk: MarketSdkLike;
  fetchText: MarketHttpFetch;
  /** 停复牌服务；未注入时按不可用处理（不回退排除任何任务） */
  suspension?: MarketSuspensionService;
  /** 缺口日期探针；未注入时使用东财探针（只读日期，不写库） */
  navigator?: GapNavigator;
  /** 当前时间（毫秒） */
  now?: () => number;
  /** 休眠（毫秒） */
  sleep?: (ms: number) => Promise<void>;
  /** 退避抖动随机源 */
  random?: () => number;
  /** 并发数覆盖（仍会被 clampConcurrency 收敛） */
  concurrency?: number;
  /** 请求速率覆盖（仍会被 clampRequestsPerSecond 收敛） */
  requestsPerSecond?: number;
  /** 同步结束后的轻量快照导出（生产环境注入；测试通常不注入） */
  exportSnapshot?: () => void;
}

/** 行情库同步服务对外接口 */
export interface MarketSyncService {
  getStatus(): MarketSyncStatus;
  /** 真实待补任务明细（与 incrementalTaskCount 同口径） */
  getPendingTasks(): MarketPendingTaskItem[];
  /** 全量回填：首次先完成证券池，再幂等生成日线任务；已有任务时恢复调度 */
  start(): Promise<MarketSyncControlResult>;
  /** 直接更新交易日历：不创建任务、不写控制状态、不启动调度器 */
  refreshCalendar(): Promise<MarketCalendarRefreshResult>;
  /** 手动增量补跑：从各任务 last_success_date 的下一交易日补到最新交易日 */
  incremental(): Promise<MarketSyncControlResult>;
  /** 刷新证券池：只重跑 active_codes / delisted_codes，并补建新证券日线任务 */
  refreshUniverse(): Promise<MarketSyncControlResult>;
  /** 直连抓取证券名录并写入本地库：不创建任务、不改控制状态、不启动调度 */
  refreshSecuritiesDirect(
    onStep?: (step: SecuritiesRefreshStepUpdate) => void
  ): Promise<SecuritiesRefreshResult>;
  /**
   * 全市场或单只证券指定区间直接更新：
   * 不创建任务、不改控制状态、不启动调度器；请求仍走服务内限速器。
   */
  updateKlineRange(
    request: MarketKlineUpdateRequest,
    onEvent?: (event: MarketKlineUpdateEvent) => void
  ): Promise<MarketKlineUpdateResult>;
  /** 只重置 failed 任务并启动调度 */
  retryFailed(): Promise<MarketSyncControlResult>;
  /** 查询当日停复牌状态 */
  getSuspensionStatus(): MarketSuspensionStatus;
  /** 按需刷新停复牌数据 */
  refreshSuspensions(): Promise<MarketSyncControlResult>;
  /** 进程启动恢复：running → pending，控制状态 idle，不自动继续 */
  recover(): void;
  /** 停止调度（应用退出） */
  stop(): void;
  /** 当前是否正在运行 */
  isRunning(): boolean;
}

/** meta 键 */
const META_CONTROL_STATE = 'sync_control_state';
const META_SYNC_MODE = 'sync_mode';
const META_SYNC_STARTED_AT = 'sync_started_at';
const META_LAST_FULL = 'last_full_backfill_at';
const META_LAST_INCREMENTAL = 'last_incremental_at';
const META_LAST_UNIVERSE = 'last_universe_refresh_at';
const META_BACKFILL_START = 'backfill_start_date';
/** 刷新证券池只执行的两个市场级任务（不重跑交易日历） */
const UNIVERSE_TASK_KINDS: readonly MarketDataKind[] = ['active_codes', 'delisted_codes'];
/** 单证券单次任务最多续拉请求数（防御性上限，避免异常数据造成长循环） */
export const GAP_RESUME_MAX_REQUESTS = 30;
/** 日期探针不可用时，逐日探测的交易日上限 */
export const GAP_RESUME_MAX_DAILY_PROBES = 250;
/** 断点停滞判定：断点落后最新交易日超过该交易日数即视为停滞 */
export const STALLED_LOOKBACK_TRADING_DAYS = 30;
const META_CONCURRENCY = 'sync_concurrency';
const META_RPS = 'sync_rps';

/**
 * 把异常展开为可读文本
 *
 * Node fetch 抛出的 `TypeError: fetch failed` 真正原因在 `error.cause`
 * （ECONNRESET / ENOTFOUND / ECONNREFUSED / TLS 错误等），只打 message 无法定位。
 * SDK 的异常也可能在 `code / status / syscall` 上带关键信息，这里一并展开。
 */
export function describeSyncError(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }

  const seen = new Set<unknown>();
  const chain: string[] = [];
  let current: unknown = error;

  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    if (seen.has(current)) {
      break;
    }
    seen.add(current);

    if (!(current instanceof Error)) {
      const text = String(current).trim();
      if (text !== '') {
        chain.push(text);
      }
      break;
    }

    const details = current as Error & {
      code?: unknown;
      status?: unknown;
      syscall?: unknown;
      hostname?: unknown;
      address?: unknown;
      port?: unknown;
      cause?: unknown;
    };
    const extras: string[] = [];
    if (typeof details.code === 'string' || typeof details.code === 'number') {
      extras.push(String(details.code));
    }
    if (typeof details.status === 'number') {
      extras.push(`HTTP ${details.status}`);
    }
    if (typeof details.syscall === 'string') {
      extras.push(details.syscall);
    }
    if (typeof details.address === 'string') {
      extras.push(details.port ? `${details.address}:${details.port}` : details.address);
    } else if (typeof details.hostname === 'string') {
      extras.push(details.hostname);
    }

    const message = current.message || current.name;
    chain.push(extras.length > 0 ? `${message} [${extras.join(' ')}]` : message);
    current = details.cause;
  }

  return chain.join(' <- cause: ');
}

/** 需要手动跟随并携带 Cookie 的状态码 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** 浏览器风格 Headers，Node 18+ 提供 getSetCookie */
type CookieHeaders = Headers & { getSetCookie?: () => string[] };

/**
 * 默认 HTTP 实现（Node/Electron 全局 fetch + 超时 + Retry-After 透出）
 * 手动跟随重定向并维护按 origin 隔离的 Cookie（北交所接口依赖该 Cookie 反爬校验）
 */
export function createDefaultFetchText(timeoutMs = 30000): MarketHttpFetch {
  const cookieJar = new Map<string, Map<string, string>>();

  const originOf = (url: string): string => new URL(url).origin;

  const storeCookies = (url: string, headers: Headers): void => {
    const extended = headers as CookieHeaders;
    const values =
      typeof extended.getSetCookie === 'function'
        ? extended.getSetCookie()
        : [headers.get('set-cookie') ?? ''].filter(value => value !== '');
    if (values.length === 0) {
      return;
    }
    const origin = originOf(url);
    const jar = cookieJar.get(origin) ?? new Map<string, string>();
    for (const raw of values) {
      const pair = raw.split(';', 1)[0].trim();
      const separator = pair.indexOf('=');
      if (separator <= 0) {
        continue;
      }
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      if (name === '' || value === '') {
        continue;
      }
      const expired = /(?:^|;)\s*max-age=0(?:;|$)/i.test(raw) || /expires=Thu,\s*01 Jan 1970/i.test(raw);
      if (expired) {
        jar.delete(name);
      } else {
        jar.set(name, value);
      }
    }
    if (jar.size > 0) {
      cookieJar.set(origin, jar);
    } else {
      cookieJar.delete(origin);
    }
  };

  const cookieHeaderFor = (url: string): string | null => {
    const jar = cookieJar.get(originOf(url));
    if (!jar || jar.size === 0) {
      return null;
    }
    const parts: string[] = [];
    jar.forEach((value, name) => {
      parts.push(`${name}=${value}`);
    });
    return parts.join('; ');
  };

  return async request => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response!: Awaited<ReturnType<typeof fetch>>;
    try {
      let currentUrl = request.url;
      let currentMethod = request.method ?? 'GET';
      let currentBody = request.body;
      for (let hop = 0; hop <= 5; hop += 1) {
        const headers: Record<string, string> = { ...(request.headers ?? {}) };
        const existingCookie = headers.Cookie ?? headers.cookie;
        const cookie = [existingCookie, cookieHeaderFor(currentUrl)].filter(Boolean).join('; ');
        delete headers.cookie;
        if (cookie !== '') {
          headers.Cookie = cookie;
        }
        response = await fetch(currentUrl, {
          method: currentMethod,
          headers,
          body: currentMethod === 'GET' ? undefined : currentBody,
          signal: controller.signal,
          redirect: 'manual',
        });
        storeCookies(currentUrl, response.headers);
        const location = response.headers.get('location');
        if (location === null || !REDIRECT_STATUSES.has(response.status)) {
          break;
        }
        if (hop === 5) {
          throw new Error('重定向次数过多');
        }
        currentUrl = new URL(location, currentUrl).toString();
        if (
          response.status === 303 ||
          ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
        ) {
          currentMethod = 'GET';
          currentBody = undefined;
        }
      }
    } catch (error) {
      // Node fetch 的网络错误 message 通常只是 "fetch failed"，补上 URL 与底层 cause
      const original = error as (Error & { retryAfterMs?: number; status?: number }) | null;
      const wrapped = new Error(
        `${request.method ?? 'GET'} ${request.url} ${
          controller.signal.aborted ? `请求超时（${timeoutMs}ms）` : '请求失败'
        }`
      ) as Error & { cause?: unknown; retryAfterMs?: number; status?: number };
      wrapped.cause = error;
      if (typeof original?.retryAfterMs === 'number') {
        wrapped.retryAfterMs = original.retryAfterMs;
      }
      if (typeof original?.status === 'number') {
        wrapped.status = original.status;
      }
      throw wrapped;
    }
    try {
      const text = await response.text();
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim()) as Error & {
          status?: number;
          retryAfterMs?: number;
        };
        error.status = response.status;
        const retryAfter = parseRetryAfter(response.headers.get('retry-after'), Date.now());
        if (retryAfter !== null) {
          error.retryAfterMs = retryAfter;
        }
        throw error;
      }
      return text;
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * 从异常中提取 `Retry-After`（毫秒）
 */
export function extractRetryAfterMs(error: unknown): number | null {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const candidate = error as {
    retryAfterMs?: unknown;
    retryAfter?: unknown;
    headers?: Record<string, unknown>;
    details?: Record<string, unknown>;
  };
  // retryAfterMs 已是毫秒；retryAfter 按秒或 HTTP 日期解析
  if (typeof candidate.retryAfterMs === 'number' && Number.isFinite(candidate.retryAfterMs)) {
    return Math.max(0, candidate.retryAfterMs);
  }
  const parsedDirect = parseRetryAfter(candidate.retryAfter);
  if (parsedDirect !== null) {
    return parsedDirect;
  }
  const header = candidate.headers?.['retry-after'] ?? candidate.headers?.['Retry-After'];
  const parsedHeader = parseRetryAfter(header);
  if (parsedHeader !== null) {
    return parsedHeader;
  }
  const detail = candidate.details?.retryAfter ?? candidate.details?.retryAfterMs;
  return parseRetryAfter(detail);
}

/** 代码前缀（stock-sdk 调用） */
export function sdkSymbol(code: string, exchange: string): string {
  return toSdkCode(code, exchange);
}

/**
 * 把 SDK 日线转换为仓储可写入的结构，并按日期去重排序
 */
export function toDailyBars(
  items: readonly MarketKlineItem[],
  startDate: string,
  endDate: string
): Array<MarketDailyBar & {
  amplitude: number | null;
  changePercent: number | null;
  changeAmount: number | null;
}> {
  const byDate = new Map<string, MarketDailyBar & {
    amplitude: number | null;
    changePercent: number | null;
    changeAmount: number | null;
  }>();

  for (const item of items) {
    const date = typeof item.date === 'string' ? item.date.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < startDate || date > endDate) {
      continue;
    }
    byDate.set(date, {
      tradeDate: date,
      open: item.open,
      high: item.high,
      low: item.low,
      close: item.close,
      volume: item.volume,
      amount: item.amount,
      turnoverRate: item.turnoverRate,
      amplitude: item.amplitude,
      changePercent: item.changePercent,
      changeAmount: item.change,
    });
  }

  return Array.from(byDate.values()).sort((left, right) =>
    left.tradeDate.localeCompare(right.tradeDate)
  );
}

/**
 * 判断某交易日是否落在停牌区间内
 * @param intervals 该证券已合并、升序且无重叠的停牌区间
 */
export function isDateInSuspension(
  intervals: readonly SuspensionInterval[],
  date: string
): boolean {
  return intervals.some(
    interval =>
      interval.start <= date && (interval.end === null || interval.end > date)
  );
}

/**
 * 创建行情库同步服务
 */
export function createMarketSyncService(deps: MarketSyncDeps): MarketSyncService {
  const db = deps.db;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const random = deps.random ?? Math.random;
  const suspension = deps.suspension ?? createUnavailableSuspensionService();

  let schedulerPromise: Promise<void> | null = null;
  let stopped = false;
  let limiter: RateLimiter | null = null;
  let current: { taskKey: string | null; stockCode: string | null } | null = null;
  let lastError: string | null = null;
  /** 本次增量 run 的批量日线缓存；全量回填与跨 run 均不使用 */
  const runDailyBarCache = new Map<string, DailyBarRow[]>();

  /** 停牌缺失分类汇总缓存；sync_state / suspension_events 变化时失效 */
  let summaryCache:
    | {
        latestTradeDate: string;
        syncRevision: number;
        suspensionRevision: number;
        suspensionStateKey: string;
        summary: MarketIncrementalSummary;
      }
    | null = null;

  const nowSec = (): number => Math.floor(now() / 1000);

  /** meta 数值读取 */
  const readMetaNumber = (key: string, fallback?: number): number | undefined => {
    const value = getMarketMeta(key, db);
    if (value === null || value.trim() === '') {
      return fallback;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  const readMode = (): MarketSyncMode | null => {
    const value = getMarketMeta(META_SYNC_MODE, db);
    return value === 'full' || value === 'incremental' || value === 'universe' ? value : null;
  };

  const readState = (): MarketSyncState => {
    const value = getMarketMeta(META_CONTROL_STATE, db);
    return value === 'running' || value === 'completed' || value === 'failed' || value === 'idle'
      ? value
      : 'idle';
  };

  const setControl = (state: MarketSyncState, mode?: MarketSyncMode): void => {
    const entries: Record<string, string | number> = {
      [META_CONTROL_STATE]: state,
      [META_BACKFILL_START]: BACKFILL_START_DATE,
    };
    if (mode) {
      entries[META_SYNC_MODE] = mode;
    }
    if (state === 'running') {
      entries[META_SYNC_STARTED_AT] = nowSec();
    }
    setMarketMeta(entries, db);
  };

  const getCalendar = (): string[] => getTradingCalendarCached(db);

  /** 读取停复牌快照；服务未注入时返回不可用状态 */
  const getSuspensionSnapshot = (latestTradeDate: string): SuspensionSnapshotView =>
    suspension.getSnapshot(latestTradeDate);

  /** 汇总增量任务；只有 sync_state / suspension_events 变化时才重新分类 */
  const getIncrementalSummary = (latestTradeDate: string): MarketIncrementalSummary => {
    const syncRevision = getSyncStateRevision(db);
    const suspensionRevision = getSuspensionEventsRevision(db);
    const snapshot = getSuspensionSnapshot(latestTradeDate);
    const suspensionStateKey = `${snapshot.dataState}:${snapshot.updatedAt ?? ''}`;
    if (
      summaryCache !== null &&
      summaryCache.latestTradeDate === latestTradeDate &&
      summaryCache.syncRevision === syncRevision &&
      summaryCache.suspensionRevision === suspensionRevision &&
      summaryCache.suspensionStateKey === suspensionStateKey
    ) {
      return summaryCache.summary;
    }

    const summary = summarizeIncrementalTasks(db, latestTradeDate, {
      calendar: getCalendar(),
      suspensionEvents: snapshot.events,
      suspensionDataState: snapshot.dataState,
    });
    summaryCache = {
      latestTradeDate,
      syncRevision,
      suspensionRevision,
      suspensionStateKey,
      summary,
    };
    return summary;
  };

  const getLatestTradeDate = (): string | null =>
    latestTradingDay(getCalendar(), localTodayIso(now()));

  /** 单次 run 内的停牌区间缓存；数据状态 / 快照时间 / 事件修订变化时失效 */
  let suspensionIntervalsCache: {
    key: string;
    intervalsByCode: Map<string, SuspensionInterval[]>;
  } | null = null;

  /**
   * 读取停牌区间（按证券合并）
   *
   * 停复牌数据状态不是 `ok` 时返回空表，调用方自动退化为「不排除任何任务」。
   */
  const getSuspensionIntervals = (
    latestTradeDate: string
  ): Map<string, SuspensionInterval[]> => {
    const snapshot = getSuspensionSnapshot(latestTradeDate);
    if (snapshot.dataState !== 'ok') {
      return new Map();
    }
    const key = `${snapshot.dataState}:${snapshot.updatedAt ?? ''}:${getSuspensionEventsRevision(db)}`;
    if (suspensionIntervalsCache !== null && suspensionIntervalsCache.key === key) {
      return suspensionIntervalsCache.intervalsByCode;
    }
    const sources: SuspensionIntervalSource[] = snapshot.events.map(event => ({
      stockCode: event.stockCode,
      suspendDate: event.suspendDate,
      actualResumeDate: event.actualResumeDate,
    }));
    const intervalsByCode = buildSuspensionIntervals(sources);
    suspensionIntervalsCache = { key, intervalsByCode };
    return intervalsByCode;
  };

  /**
   * 判断任务缺失尾部 `[nextTradingDay(last_success_date), endDate]` 是否全部被停牌区间覆盖
   *
   * 以 `last_success_date`（而非下载起点）为基准，保证全量回填与增量补跑口径一致。
   */
  const suspensionCoversGap = (
    stockCode: string | null,
    lastSuccessDate: string | null,
    endDate: string
  ): boolean => {
    if (!stockCode || !lastSuccessDate) {
      return false;
    }
    const snapshot = getSuspensionSnapshot(endDate);
    if (snapshot.dataState !== 'ok') {
      return false;
    }
    const firstMissingDate = nextTradingDay(getCalendar(), lastSuccessDate);
    if (!firstMissingDate || firstMissingDate > endDate) {
      return false;
    }
    const intervals = getSuspensionIntervals(endDate).get(stockCode);
    if (!intervals || intervals.length === 0) {
      return false;
    }
    return isTailCovered(intervals, firstMissingDate, endDate);
  };

  /**
   * 修复被「无 bar 即推进到终点」误推进的断点
   *
   * 只处理 `last_success_date` 晚于库内最后一根日线、且两者之间的交易日全部被已确认
   * 停牌区间覆盖的在市证券；把断点修回最后一根日线日期，幂等且不触碰缺口记录。
   * @returns 被修复的任务数
   */
  const repairSuspensionAdvancedBreakpoints = (): number => {
    try {
      const latest = getLatestTradeDate();
      if (!latest) {
        return 0;
      }
      const snapshot = getSuspensionSnapshot(latest);
      if (snapshot.dataState !== 'ok') {
        return 0;
      }
      const candidates = listAdvancedBreakpointTasks(db);
      if (candidates.length === 0) {
        return 0;
      }
      const calendar = getCalendar();
      const intervalsByCode = getSuspensionIntervals(latest);
      let repaired = 0;
      for (const item of candidates) {
        const firstUnconfirmed = nextTradingDay(calendar, item.lastBarDate);
        if (!firstUnconfirmed || firstUnconfirmed > item.lastSuccessDate) {
          continue;
        }
        const intervals = intervalsByCode.get(item.stockCode);
        if (!intervals || intervals.length === 0) {
          continue;
        }
        if (!isTailCovered(intervals, firstUnconfirmed, item.lastSuccessDate)) {
          continue;
        }
        if (repairTaskBreakpoint(db, item.taskKey, item.lastBarDate, nowSec()) > 0) {
          repaired += 1;
          log.info(
            `修复停牌误推进断点: ${item.stockCode} ${item.lastSuccessDate} → ${item.lastBarDate}`
          );
        }
      }
      if (repaired > 0) {
        summaryCache = null;
        log.info(`停牌误推进断点修复完成: ${repaired} 个任务`);
      }
      return repaired;
    } catch (error) {
      log.warn(`停牌误推进断点修复失败（不阻断启动）: ${describeSyncError(error)}`);
      return 0;
    }
  };

  /**
   * 清理不再属于真实缺口、但仍为 pending 的日线任务
   *
   * 停复牌数据不是 `ok` 时，真实缺口集合等于全部待补任务，调用不会清理任何任务。
   * @returns 清理的任务数
   */
  const clearCoveredPendingTasks = (): number => {
    const latest = getLatestTradeDate();
    if (!latest) {
      return 0;
    }
    const summary = getIncrementalSummary(latest);
    const cleaned = markPendingDailyTasksSuccessExcept(db, summary.realGapTaskKeys, nowSec());
    if (cleaned > 0) {
      summaryCache = null;
      log.info(
        `调度前清理非真实缺口 pending: ${cleaned} 个（停牌覆盖 ${summary.suspensionCoveredTaskCount} 个）`
      );
    }
    return cleaned;
  };

  /**
   * 修复「已成功但断点停滞」的日线任务
   *
   * 这类任务不会被调度器领取（不是 pending/failed），用户点任何按钮都不会重跑，
   * 表现为 `last_success_date` 永远停在某个历史日期。命中后置为 `pending` 并保留断点，
   * 由下一次「开始/继续」通过缺口续拉补齐；不清空断点、不删除已有数据。
   * 缺失尾部已被确认停牌区间完全覆盖的证券不重置：它们本来就等复牌，重置只会白跑。
   * @returns 被重置的证券数量
   */
  const healStalledDailyTasks = (): number => {
    try {
      const latest = getLatestTradeDate();
      if (!latest) {
        return 0;
      }
      const calendar = getCalendar();
      const latestIndex = calendar.indexOf(latest);
      if (latestIndex < 0) {
        return 0;
      }
      const thresholdDate =
        calendar[Math.max(0, latestIndex - STALLED_LOOKBACK_TRADING_DAYS)];
      if (!thresholdDate) {
        return 0;
      }
      const stalled = listStalledRawDailyTasks(db, thresholdDate);
      if (stalled.length === 0) {
        return 0;
      }
      const allCodes = Array.from(new Set(stalled.map(item => item.stockCode)));
      const coveredKeys = new Set(
        getIncrementalSummary(latest).suspensionCoveredTaskKeys
      );
      const codes = allCodes.filter(
        code => !coveredKeys.has(buildTaskKey(code, 'raw_daily'))
      );
      const skipped = allCodes.length - codes.length;
      if (codes.length === 0) {
        log.info(`断点停滞自愈：${skipped} 只证券属于停牌覆盖，跳过重置`);
        return 0;
      }
      resetTasksForStocks(db, codes, nowSec());
      log.info(
        `断点停滞自愈：${codes.length} 只证券的日线任务已重置为待补（断点保留）` +
          (skipped > 0 ? `，停牌覆盖跳过 ${skipped} 只` : '')
      );
      return codes.length;
    } catch (error) {
      log.warn(`断点停滞自愈失败（不阻断同步）: ${describeSyncError(error)}`);
      return 0;
    }
  };

  repairSuspensionAdvancedBreakpoints();
  healStalledDailyTasks();

  /** 确保限速器已创建；批量预取发生在调度器启动前，不能依赖 runScheduler 初始化 */
  const ensureLimiter = (): RateLimiter => {
    if (!limiter) {
      const rps = clampRequestsPerSecond(readMetaNumber(META_RPS, deps.requestsPerSecond));
      limiter = createPacedRateLimiter({ intervalMs: intervalMsForRps(rps), now, sleep });
    }
    return limiter;
  };

  /** 限速包裹：所有 HTTP / SDK 请求（含重试）都必须经过 */
  const limited = async <T>(fn: () => Promise<T>): Promise<T> => {
    await ensureLimiter().acquire();
    return fn();
  };

  /** 带限速的 SDK 视图 */
  const limitedSdk = (): MarketSdkLike => ({
    getHistoryKline: (symbol, options) => limited(() => deps.sdk.getHistoryKline(symbol, options)),
    getAShareCodeList: options => limited(() => deps.sdk.getAShareCodeList(options)),
    getTradingCalendar: () => limited(() => deps.sdk.getTradingCalendar()),
    getAllQuotesByCodes: deps.sdk.getAllQuotesByCodes
      ? codes => limited(() => (deps.sdk.getAllQuotesByCodes as NonNullable<MarketSdkLike['getAllQuotesByCodes']>)(codes))
      : undefined,
    search: deps.sdk.search ? keyword => limited(() => (deps.sdk.search as NonNullable<MarketSdkLike['search']>)(keyword)) : undefined,
  });

  /** 带限速的 HTTP 视图 */
  const limitedFetch: MarketHttpFetch = request => limited(() => deps.fetchText(request));

  /** 缺口日期探针：默认东财，只读日期，不写库、不参与因子 */
  const navigator = deps.navigator ?? createEastmoneyGapNavigator({ fetchText: limitedFetch });

  /**
   * 增量启动前批量预取真实缺口证券的原始日线。
   *
   * 批次失败后按固定的 3 次上限做退避重试（复用 computeNextRetryAt），
   * 重试耗尽或收到停止信号时保持缓存为空，由各任务的单股请求兜底；
   * 不在这里复制任务状态/失败判定逻辑。
   */
  const prefetchIncrementalBars = async (
    latestTradeDate: string,
    summary: MarketIncrementalSummary
  ): Promise<void> => {
    if (!SOHU_BATCH_ENABLED) {
      return;
    }
    const getHistoryKlines = deps.sdk.getHistoryKlines;
    if (!getHistoryKlines) {
      return;
    }

    const tasks: SohuBatchTaskInput[] = [];
    for (const taskKey of summary.realGapTaskKeys) {
      const stockCode = taskKey.split(':')[0];
      const firstMissingDate = summary.gapStartByTaskKey[taskKey];
      const anchorDate = summary.anchorByTaskKey[taskKey];
      if (stockCode && firstMissingDate) {
        tasks.push({ stockCode, firstMissingDate, anchorDate: anchorDate ?? '' });
      }
    }

    const plans = buildSohuBatchPlans(tasks, getCalendar(), latestTradeDate);
    if (plans.length > 0) {
      log.info(`搜狐批量日线预取开始: ${plans.length} 批，${tasks.length} 只`);
    }
    for (const plan of plans) {
      const symbols: string[] = [];
      for (const code of plan.stockCodes) {
        const security = getSecurity(db, code);
        if (security) {
          symbols.push(sdkSymbol(security.code, security.exchange));
        }
      }
      if (symbols.length === 0) {
        continue;
      }

      let lastError: unknown;
      let succeeded = false;
      for (let attempt = 0; attempt <= SOHU_BATCH_MAX_RETRIES; attempt += 1) {
        if (stopped) {
          break;
        }
        try {
          const bySymbol = await limited(() =>
            getHistoryKlines(symbols, {
              period: 'daily',
              adjust: '',
              startDate: isoToYmd(plan.requestStartDate),
              endDate: isoToYmd(plan.endDate),
            })
          );
          for (const symbol of symbols) {
            runDailyBarCache.set(
              symbol,
              toDailyBars(bySymbol.get(symbol) ?? [], plan.requestStartDate, plan.endDate)
            );
          }
          succeeded = true;
          break;
        } catch (error) {
          lastError = error;
          if (stopped || attempt >= SOHU_BATCH_MAX_RETRIES) {
            break;
          }
          const retryAt = computeNextRetryAt({
            retryCount: attempt + 1,
            now: now(),
            retryAfterMs: extractRetryAfterMs(error),
            random,
          });
          const waitMs = Math.max(0, retryAt - now());
          log.warn(
            `搜狐批量日线预取失败（${symbols.length} 只，${plan.requestStartDate}~${plan.endDate}），第 ${
              attempt + 1
            } 次重试将在 ${Math.round(waitMs / 1000)}s 后开始: ${describeSyncError(error)}`
          );
          while (!stopped) {
            const remaining = retryAt - now();
            if (remaining <= 0) {
              break;
            }
            await sleep(Math.min(remaining, 500));
          }
        }
      }
      if (succeeded) {
        // debug 级别：只走 console 传输（dev 终端可见），文件传输保留 info 及以上，批次明细不落盘
        log.debug(
          `搜狐批量日线预取成功（${symbols.length} 只，${plan.requestStartDate}~${plan.endDate}）`
        );
      }
      if (!succeeded && lastError !== undefined) {
        log.warn(
          `搜狐批量日线预取失败（${symbols.length} 只，${plan.requestStartDate}~${plan.endDate}），回退单股: ${describeSyncError(lastError)}`
        );
      }
      if (stopped) {
        return;
      }
    }
    if (plans.length > 0) {
      log.info(`搜狐批量日线预取完成: ${plans.length} 批，缓存 ${runDailyBarCache.size} 只`);
    }
  };

  /** 拉取某证券原始日线（复权因子由本地推导，不再按复权类型发请求） */
  const fetchBars = async (
    security: MarketSecurityRow,
    startDate: string,
    endDate: string,
    options: { cache?: boolean; usePrefetch?: boolean } = {}
  ): Promise<DailyBarRow[]> => {
    const symbol = sdkSymbol(security.code, security.exchange);
    const useCache = options.cache ?? true;
    // 增量任务默认读本次 run 的批量缓存；区间更新显式开启，避免依赖 sync_mode
    const prefetchEnabled = options.usePrefetch ?? readMode() === 'incremental';
    const cached = useCache && prefetchEnabled ? runDailyBarCache.get(symbol) : undefined;
    if (cached) {
      return cached.filter(bar => bar.tradeDate >= startDate && bar.tradeDate <= endDate);
    }

    const items = await limited(() =>
      deps.sdk.getHistoryKline(symbol, {
        period: 'daily',
        adjust: '',
        startDate: isoToYmd(startDate),
        endDate: isoToYmd(endDate),
      })
    );
    return toDailyBars(items, startDate, endDate);
  };

  /** 日期 +1 天（YYYY-MM-DD） */
  const nextCalendarDay = (isoDate: string): string => {
    const date = new Date(`${isoDate}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + 1);
    return date.toISOString().slice(0, 10);
  };

  /** 本次请求已覆盖（可据此判定缺口）的区间 */
  interface CoveredRange {
    start: string;
    end: string;
  }

  /** 缺口续拉结果 */
  interface ResumeResult {
    /** 所有响应合并后的原始日线（升序） */
    bars: DailyBarRow[];
    /** 本次已请求并覆盖的区间；区间内缺失的交易日才允许记为缺口 */
    coveredRanges: CoveredRange[];
    /** 日期探针返回的「有数据的交易日」 */
    navigatorDates: Set<string>;
    /** 探针是否可用（不可用时缺口原因只能记为「搜狐未返回」） */
    navigatorAvailable: boolean;
    /** 预算耗尽，未能追平 endDate（保留断点，下次继续） */
    exhausted: boolean;
    /** 探针确认没有更多可取得的数据（断点可推进到终点，避免每次重跑） */
    noMoreData: boolean;
    /** 本次向数据源发起的请求次数（含探针） */
    requests: number;
  }

  /**
   * 拉取原始日线，缺口处按「游标推进 + 日期探针导航」续拉
   *
   * 搜狐 `hisHq` 的规则：起点当天无数据直接返回空，连续段遇长缺口截断。
   * 因此响应为空时不能用「回退缓冲」或「固定分片」推进，必须从探针给出的
   * 「有数据的交易日」重新开始；探针日搜狐仍为空时把指针推进到下一个候选日。
   * 探针不可用时降级为逐日探测（单日窗口空即证明该日无数据）。
   */
  const collectBarsWithResume = async (
    security: MarketSecurityRow,
    firstStart: string,
    endDate: string,
    options: {
      /** 显式启用本次 run 的批量预取缓存（区间更新使用） */
      usePrefetch?: boolean;
      /** 拉取进度：请求次数、已取得条数、最新日期 */
      onProgress?: (progress: { requests: number; bars: number; lastDate: string | null }) => void;
    } = {}
  ): Promise<ResumeResult> => {
    const byDate = new Map<string, DailyBarRow>();
    const coveredRanges: CoveredRange[] = [];
    const navigatorDates = new Set<string>();
    let navigatorAvailable = true;
    let exhausted = false;
    let noMoreData = false;
    let requests = 0;
    let probes = 0;
    let cursor = firstStart;
    const calendar = getCalendar();
    const current = now();
    const todayIso = localTodayIso(current);
    // 17:00 前当天日线尚未发布，游标顶到当天时不再发起单日请求
    const beforePublishCutoff = current < new Date(`${todayIso}T17:00:00`).getTime();
    // 退市证券不续拉：仍按原有「一次请求」语义处理
    const resumeEnabled = security.isActive;

    let latestBarDate: string | null = null;
    const merge = (rows: readonly DailyBarRow[]): string | null => {
      let last: string | null = null;
      for (const row of rows) {
        byDate.set(row.tradeDate, row);
        if (last === null || row.tradeDate > last) {
          last = row.tradeDate;
        }
      }
      if (last !== null && (latestBarDate === null || last > latestBarDate)) {
        latestBarDate = last;
      }
      return last;
    };

    const reportProgress = (): void => {
      options.onProgress?.({
        requests: requests + probes,
        bars: byDate.size,
        lastDate: latestBarDate,
      });
    };

    const advance = (last: string): string =>
      nextTradingDay(calendar, last) ?? nextCalendarDay(last);

    /** 未追平时把剩余区间登记为覆盖范围，供缺口记录使用 */
    const markRemainder = (): void => {
      if (cursor <= endDate) {
        coveredRanges.push({ start: cursor, end: endDate });
      }
    };

    // 停止调度后立即退出续拉，避免任务结束后继续发请求（例如数据库已关闭）
    let cancelled = false;

    for (;;) {
      if (stopped) {
        cancelled = true;
        break;
      }
      if (cursor > endDate) {
        break;
      }
      // 17:00 前当天日线尚未发布：游标顶到当天时直接结束，不发单日请求、不记缺口
      if (cursor >= endDate && endDate >= todayIso && beforePublishCutoff) {
        break;
      }
      if (requests >= GAP_RESUME_MAX_REQUESTS) {
        exhausted = true;
        markRemainder();
        break;
      }

      // 首次请求可命中增量预取缓存，之后必须直连，否则缓存外的区间会一直为空
      const fetched = await fetchBars(security, cursor, endDate, {
        cache: requests === 0 && probes === 0,
        usePrefetch: options.usePrefetch,
      });
      requests += 1;
      reportProgress();

      if (fetched.length > 0) {
        const last = merge(fetched) ?? cursor;
        coveredRanges.push({ start: cursor, end: last });
        if (last >= endDate) {
          break;
        }
        cursor = advance(last);
        continue;
      }

      if (!resumeEnabled) {
        break;
      }

      // 只剩「今天」这一天且没有数据：当日行情尚未发布，不记缺口、不推进断点
      if (cursor >= endDate && endDate >= todayIso) {
        break;
      }

      // 用日期探针定位「缺口之后第一个有数据的交易日」
      let matched = false;
      const navDates = await navigator.fetchDates(
        { code: security.code, exchange: security.exchange },
        cursor,
        endDate
      );
      if (navDates === null) {
        navigatorAvailable = false;
      } else {
        navDates.forEach(date => navigatorDates.add(date));
        for (const date of navDates) {
          if (stopped) {
            cancelled = true;
            break;
          }
          if (date < cursor || date > endDate) {
            continue;
          }
          if (probes >= GAP_RESUME_MAX_DAILY_PROBES) {
            exhausted = true;
            break;
          }
          const candidates = await fetchBars(security, date, endDate, {
            cache: false,
            usePrefetch: options.usePrefetch,
          });
          probes += 1;
          reportProgress();
          if (candidates.length === 0) {
            // 探针有数据、搜狐没有：该日已证「数据源缺失」，指针推进到下一个候选日
            coveredRanges.push({ start: date, end: date });
            continue;
          }
          const last = merge(candidates) ?? date;
          coveredRanges.push({ start: date, end: last });
          cursor = last >= endDate ? endDate : advance(last);
          matched = true;
          break;
        }
      }
      if (exhausted) {
        markRemainder();
        break;
      }
      if (cancelled) {
        break;
      }
      if (matched) {
        // 续拉到 endDate 本身时仍需再请求一次，不能因为 cursor 追平就判定完成
        if (cursor > endDate) {
          break;
        }
        continue;
      }

      // 探针可用但没有更多候选日：确认该区间没有更多可取得的数据
      if (navigatorAvailable) {
        markRemainder();
        noMoreData = true;
        break;
      }

      // 探针不可用：按交易日逐日探测，单日空即记为已证空
      const tradingDays = calendar.filter(date => date >= cursor && date <= endDate);
      let found = false;
      for (const day of tradingDays) {
        if (stopped) {
          cancelled = true;
          break;
        }
        if (probes >= GAP_RESUME_MAX_DAILY_PROBES) {
          exhausted = true;
          break;
        }
        const single = await fetchBars(security, day, day, {
          cache: false,
          usePrefetch: options.usePrefetch,
        });
        probes += 1;
        reportProgress();
        coveredRanges.push({ start: day, end: day });
        if (single.length === 0) {
          continue;
        }
        merge(single);
        cursor = advance(day);
        found = true;
        break;
      }
      if (exhausted) {
        markRemainder();
        break;
      }
      if (cancelled) {
        break;
      }
      if (!found) {
        markRemainder();
        noMoreData = true;
        break;
      }
      if (cursor > endDate) {
        break;
      }
    }

    const bars = Array.from(byDate.values()).sort((left, right) =>
      left.tradeDate.localeCompare(right.tradeDate)
    );
    return {
      bars,
      coveredRanges,
      navigatorDates,
      navigatorAvailable,
      exhausted,
      noMoreData,
      requests: requests + probes,
    };
  };

  /**
   * 记录本次请求覆盖区间内的缺口
   *
   * 只对「实际请求过」的区间做判定：未请求的区间不记为缺口。
   * 探针可用且探针没有该交易日 → 「两源均无」；否则（探针有但搜狐没有，或探针不可用）
   * → 「数据源缺失」。
   * 已确认停牌覆盖的交易日不记为缺口：停牌事实由停牌事件表承载。
   * @param suspensionIntervals 该证券已确认停牌区间（停复牌数据非 ok 时为空）
   */
  const recordResumeGaps = (
    security: MarketSecurityRow,
    result: ResumeResult,
    suspensionIntervals: readonly SuspensionInterval[] = []
  ): number => {
    if (result.coveredRanges.length === 0) {
      return 0;
    }
    const barDates = new Set(result.bars.map(bar => bar.tradeDate));
    const calendar = getCalendar();
    const listDate = security.listDate;
    const sourceMissing: string[] = [];
    const bothMissing: string[] = [];
    const seen = new Set<string>();

    for (const range of result.coveredRanges) {
      for (const date of calendar) {
        if (date < range.start || date > range.end) {
          continue;
        }
        if (listDate !== null && date < listDate) {
          continue;
        }
        if (barDates.has(date) || seen.has(date)) {
          continue;
        }
        if (isDateInSuspension(suspensionIntervals, date)) {
          continue;
        }
        seen.add(date);
        const knownByNavigator = result.navigatorDates.has(date);
        if (result.navigatorAvailable && !knownByNavigator) {
          bothMissing.push(date);
        } else {
          sourceMissing.push(date);
        }
      }
    }

    const remaining = GAP_ISSUE_LIMIT;
    const issues = [
      ...buildGapIssues(security.code, sourceMissing, GAP_REASON_SOURCE_MISSING, remaining),
      ...buildGapIssues(security.code, bothMissing, GAP_REASON_BOTH_MISSING, remaining),
    ].slice(0, remaining);
    recordIssues(issues);
    return issues.length;
  };

  /** 日线行转因子推导所需的 K 线结构 */
  const toKlineItems = (bars: readonly DailyBarRow[]): MarketKlineItem[] =>
    bars.map(bar => ({
      date: bar.tradeDate,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
      amount: bar.amount,
      amplitude: bar.amplitude,
      changePercent: bar.changePercent,
      change: bar.changeAmount,
      turnoverRate: bar.turnoverRate,
    }));

  /** 库内原始日线行转因子推导所需的 K 线结构 */
  const rawRowsToKlineItems = (rows: readonly MarketDailyRawRow[]): MarketKlineItem[] =>
    rows.map(row => ({
      date: row.tradeDate,
      open: row.open,
      high: row.high,
      low: row.low,
      close: row.close,
      volume: row.volume,
      amount: row.amount,
      amplitude: row.amplitude,
      changePercent: row.changePercent,
      change: row.changeAmount,
      turnoverRate: row.turnoverRate,
    }));

  /**
   * 由累计因子与原始收盘价生成待写入的因子行
   * @param dates 需要写入的交易日
   * @param factors 累计因子
   * @param rawCloseByDate 交易日 → 原始收盘价
   * @returns 有效行与非法行（非法行用于质量异常）
   */
  const buildFactorRows = (
    dates: readonly string[],
    factors: SohuFactorSet,
    rawCloseByDate: ReadonlyMap<string, number | null>
  ): {
    rows: MarketFactorRow[];
    invalid: Array<{
      tradeDate: string;
      rawClose: number | null;
      qfqFactor: number | null;
      hfqFactor: number | null;
    }>;
  } => {
    const rows: MarketFactorRow[] = [];
    const invalid: Array<{
      tradeDate: string;
      rawClose: number | null;
      qfqFactor: number | null;
      hfqFactor: number | null;
    }> = [];

    for (const tradeDate of dates) {
      const rawClose = rawCloseByDate.get(tradeDate) ?? null;
      const qfqFactor = factors.qfq.get(tradeDate) ?? null;
      const hfqFactor = factors.hfq.get(tradeDate) ?? null;
      const usable =
        rawClose !== null &&
        rawClose > 0 &&
        qfqFactor !== null &&
        hfqFactor !== null &&
        Number.isFinite(qfqFactor) &&
        Number.isFinite(hfqFactor) &&
        qfqFactor > 0 &&
        hfqFactor > 0;
      if (!usable) {
        invalid.push({ tradeDate, rawClose, qfqFactor, hfqFactor });
        continue;
      }
      rows.push({ tradeDate, qfqFactor: qfqFactor as number, hfqFactor: hfqFactor as number });
    }

    return { rows, invalid };
  };

  /** 写入因子行并记录非法因子（失败只记录，不阻断任务） */
  const writeFactorRows = (
    stockCode: string,
    rows: readonly MarketFactorRow[],
    invalid: ReadonlyArray<{
      tradeDate: string;
      rawClose: number | null;
      qfqFactor: number | null;
      hfqFactor: number | null;
    }>,
    replace: boolean
  ): void => {
    if (rows.length === 0) {
      recordIssues(detectFactorInvalid(stockCode, invalid));
      return;
    }
    if (replace) {
      replaceAdjustFactors(db, stockCode, rows, undefined, nowSec());
    } else {
      upsertAdjustFactors(db, stockCode, rows, undefined, nowSec());
    }
    recordIssues(detectFactorInvalid(stockCode, invalid.filter(row => row.rawClose !== null && row.rawClose > 0)));
  };

  /**
   * 全历史因子重算并整只替换（只读库内原始日线，零网络请求）
   *
   * 全量回填、增量除权重标定、库内因子缺失三种场景共用。
   */
  const rebuildFactorsFromRaw = (stockCode: string): void => {
    const rawRows = readDailyRaw(db, stockCode);
    if (rawRows.length === 0) {
      return;
    }
    const items = rawRowsToKlineItems(rawRows);
    const derived = deriveSohuFactors(items);
    const rawCloseByDate = new Map<string, number | null>();
    for (const item of items) {
      rawCloseByDate.set(item.date, item.close);
    }
    const { rows, invalid } = buildFactorRows(items.map(item => item.date), derived, rawCloseByDate);
    writeFactorRows(stockCode, rows, invalid, true);
  };

  /**
   * 增量任务的因子维护
   *
   * - 库内无可用因子：退化为库内全量重算（不额外请求）
   * - 区间含除权除息（含区间首日）：按库内原始日线重算全历史因子，替代补拉全历史 qfq
   * - 否则复权因子在相邻事件之间恒定，新区间沿用库内最近的因子值，只追加新区间行
   *
   * 无事件路径只读取最近因子值，不构造该证券全历史因子 Map。
   */
  const refreshIncrementFactors = (
    stockCode: string,
    bars: readonly DailyBarRow[],
    newDates: readonly string[]
  ): void => {
    const qfqBase = readLatestAdjustFactor(db, stockCode, 'qfq');
    const hfqBase = readLatestAdjustFactor(db, stockCode, 'hfq');
    if (qfqBase === null || hfqBase === null) {
      rebuildFactorsFromRaw(stockCode);
      return;
    }

    // bars 已包含增量起点前一交易日，可直接识别区间首日除权除息。
    const items = toKlineItems(bars);
    const derived = deriveSohuFactors(items);
    if (derived.eventFactors.size > 0) {
      log.info(`检测到除权除息，按库内原始日线重算全历史因子: ${stockCode}`);
      rebuildFactorsFromRaw(stockCode);
      return;
    }

    const carried: SohuFactorSet = {
      qfq: new Map(newDates.map(date => [date, qfqBase] as const)),
      hfq: new Map(newDates.map(date => [date, hfqBase] as const)),
    };
    const rawCloseByDate = new Map<string, number | null>();
    for (const bar of bars) {
      rawCloseByDate.set(bar.tradeDate, bar.close);
    }
    const { rows, invalid } = buildFactorRows(newDates, carried, rawCloseByDate);
    writeFactorRows(stockCode, rows, invalid, false);
  };

  /** 记录质量异常（失败不阻断导入） */
  const recordIssues = (issues: MarketQualityIssue[]): void => {
    if (issues.length === 0) {
      return;
    }
    try {
      insertQualityIssues(db, issues, nowSec());
    } catch (error) {
      log.warn(`质量异常写入失败（不阻断导入）: ${String(error)}`);
    }
  };

  /**
   * 原始日线质量检查
   * @param suspensionIntervals 该证券已确认停牌区间；覆盖的交易日不计为缺口
   */
  const collectRawIssues = (
    security: MarketSecurityRow,
    bars: readonly MarketDailyBar[],
    range: { startDate: string; endDate: string },
    suspensionIntervals: readonly SuspensionInterval[] = []
  ): MarketQualityIssue[] => {
    const issues: MarketQualityIssue[] = [
      ...detectDuplicateDates(security.code, bars),
      ...detectOhlcInvalid(security.code, bars),
      ...detectPriceJump(security.code, bars),
    ];

    const actualDates = bars.map(bar => bar.tradeDate);
    const firstBar = actualDates.length > 0 ? actualDates[0] : null;
    // 期望区间从「上市日与请求起点」的较晚者开始，避免未上市期间被误判为缺口
    const listDate = security.listDate;
    const expectedStart =
      listDate && listDate > range.startDate ? listDate : range.startDate;
    const gapEnd = firstBar && firstBar < expectedStart ? firstBar : range.endDate;
    const expected = getCalendar().filter(
      date =>
        date >= expectedStart &&
        date <= gapEnd &&
        !isDateInSuspension(suspensionIntervals, date)
    );
    if (expected.length > 0) {
      issues.push(...detectGap(security.code, expected, actualDates));
    }

    if (actualDates.length > 0) {
      issues.push(...detectStale(security.code, actualDates[actualDates.length - 1], range.endDate));
    }

    return issues;
  };

  /** 执行市场级任务 */
  const runMarketTask = async (kind: MarketDataKind): Promise<void> => {
    if (kind === 'calendar') {
      // 历史遗留的日历任务行不再同步日历，直接放行以免阻塞回填
      log.info('跳过历史交易日历任务：日历改由「更新交易日历」入口维护');
      return;
    }
    const scope: UniverseScope = kind === 'active_codes' ? 'active' : 'delisted';
    const result = await syncSecuritiesUniverse(
      db,
      { fetchText: limitedFetch, sdk: limitedSdk(), now },
      scope
    );
    log.info(`证券池任务完成（${kind}）: 共 ${result.total} 只，在市 ${result.active} 只`);
  };

  /** 执行单只股票的日线任务（一次请求完成原始日线、复权因子与派生周期） */
  const runDailyTask = async (task: MarketTaskRow): Promise<string | null> => {
    const stockCode = task.stockCode;
    if (!stockCode) {
      throw new Error(`日线任务缺少股票代码: ${task.taskKey}`);
    }
    const security = getSecurity(db, stockCode);
    if (!security) {
      throw new Error(`证券不存在: ${stockCode}`);
    }

    const mode = readMode() ?? 'full';
    const calendar = getCalendar();
    const endDate = latestTradingDay(calendar, localTodayIso(now()));
    if (!endDate) {
      throw new Error('交易日历为空，无法确定下载终点');
    }

    let startDate = BACKFILL_START_DATE;
    let requestStartDate = startDate;
    let incremental = false;
    if (mode === 'incremental') {
      if (!task.lastSuccessDate) {
        throw new Error('增量任务缺少 last_success_date，请先完成全量回填');
      }
      const next = nextTradingDay(calendar, task.lastSuccessDate);
      if (!next || next > endDate) {
        // 已追平最新交易日：不发请求，保持原断点
        return task.lastSuccessDate;
      }
      startDate = next;
      // 请求下界取最后有行情的交易日作为锚点；不能简单前移一个交易日，
      // 因为停牌会让“前一交易日”没有 bar，导致区间首日除权除息无法识别
      requestStartDate =
        task.lastSuccessDate < startDate
          ? task.lastSuccessDate
          : previousTradingDay(calendar, startDate) ?? startDate;
      incremental = true;
    }

    const startIso = ymdToIso(startDate);
    const requestStartIso = ymdToIso(requestStartDate);
    // 缺口续拉：响应为空或截断时继续请求，直到追平或耗尽预算
    const resumed = await collectBarsWithResume(security, requestStartIso, endDate);
    const bars = resumed.bars;
    // 前移带回的前一交易日只参与因子推导，不改变断点推进口径
    const newBars = incremental ? bars.filter(bar => bar.tradeDate >= startIso) : bars;

    // 缺失尾部被确认停牌覆盖时，不推进断点、不记录缺口：停牌事实由停牌事件表承载
    const suspensionCovered = suspensionCoversGap(stockCode, task.lastSuccessDate, endDate);
    // 停复牌数据非 ok 时返回空表，缺口记录自动退化为原口径
    const suspensionIntervals = getSuspensionIntervals(endDate).get(stockCode) ?? [];

    if (newBars.length > 0) {
      upsertDailyRaw(db, stockCode, newBars, DAILY_RAW_SOURCE, nowSec());
      // 复牌后首根有效日线可关闭未关闭的停牌事件；失败不影响行情写入，
      // 下一次停复牌刷新仍可按明确复牌日/快照缺席补关。
      try {
        closeSuspensionEventsForBars(
          db,
          stockCode,
          newBars.map(bar => bar.tradeDate),
          nowSec()
        );
      } catch (error) {
        log.warn(`关闭停牌事件失败（不阻断行情写入）: ${stockCode} ${describeSyncError(error)}`);
      }
      // 周/月派生只依赖原始日线；从受影响周期开始重建
      rebuildDerivedPeriods(db, stockCode, 'weekly', {
        fromDate: startIso,
        calendar,
        now: nowSec(),
      });
      rebuildDerivedPeriods(db, stockCode, 'monthly', {
        fromDate: startIso,
        calendar,
        now: nowSec(),
      });
      recordIssues(
        collectRawIssues(security, newBars, { startDate: startIso, endDate }, suspensionIntervals)
      );
    }

    // 缺口记录独立于「本次是否有新增 bar」：卡死任务也要能留下缺口证据
    recordResumeGaps(security, resumed, suspensionIntervals);
    if (resumed.exhausted) {
      log.warn(`缺口续拉达到预算上限，剩余区间记为缺口（保留断点）: ${stockCode} ${security.name}`);
    } else if (resumed.noMoreData && suspensionCovered) {
      log.info(
        `停牌覆盖缺失尾部，保留断点 ${task.lastSuccessDate}: ${stockCode} ${security.name}`
      );
    } else if (resumed.noMoreData) {
      log.info(`缺口续拉未取得更多数据，断点推进到 ${endDate}: ${stockCode} ${security.name}`);
    }

    // 因子由同一批原始日线推导：全量/补算走库内全历史重算，增量按需合并或重标定
    if (incremental) {
      if (newBars.length > 0) {
        refreshIncrementFactors(
          stockCode,
          bars,
          newBars.map(bar => bar.tradeDate)
        );
      }
    } else {
      rebuildFactorsFromRaw(stockCode);
    }

    if (bars.length === 0) {
      if (suspensionCovered) {
        log.info(
          `区间内无 bar 且被停牌覆盖，保留断点 ${task.lastSuccessDate}: ${stockCode} ${security.name}`
        );
        return task.lastSuccessDate;
      }
      // 未上市期间或区间内无交易日：视为正常结果，断点推进到终点
      return endDate;
    }

    // 探针确认没有更多可取得的数据：断点推进到终点，避免每次运行重复探测同一缺口
    if (resumed.noMoreData) {
      if (suspensionCovered) {
        return task.lastSuccessDate;
      }
      return endDate;
    }

    const latestTradeDate = bars[bars.length - 1].tradeDate;
    log.info(
      `${incremental ? '增量' : '全量'}日线下载成功: ${stockCode} ${security.name} ${newBars.length} 条, 截至 ${latestTradeDate}`
    );
    return latestTradeDate;
  };

  /** 区间更新步骤上报器 */
  interface RangeUpdateReporter {
    begin(id: string, detail?: string): void;
    done(
      id: string,
      extra?: Pick<MarketKlineUpdateStepUpdate, 'count' | 'error' | 'startedAt' | 'detail'>
    ): void;
    fail(id: string, error: string): void;
  }

  /** 单只证券区间更新结果 */
  interface SingleRangeUpdateOutcome {
    barsWritten: number;
    requests: number;
    firstDate: string | null;
    latestDate: string | null;
    issueCount: number;
  }

  /** 创建区间更新步骤上报器；步骤耗时由服务内部维护 */
  const createRangeReporter = (
    emit: (event: MarketKlineUpdateEvent) => void
  ): RangeUpdateReporter => {
    const startedAtByStep = new Map<string, number>();
    return {
      begin(id, detail) {
        const startedAt = Date.now();
        startedAtByStep.set(id, startedAt);
        emit({ step: { id, status: 'running', startedAt, detail } });
      },
      done(id, extra = {}) {
        const startedAt = startedAtByStep.get(id) ?? Date.now();
        emit({ step: { id, status: 'done', durationMs: Date.now() - startedAt, ...extra } });
      },
      fail(id, error) {
        const startedAt = startedAtByStep.get(id) ?? Date.now();
        emit({ step: { id, status: 'failed', durationMs: Date.now() - startedAt, error } });
      },
    };
  };

  /**
   * 区间更新的因子维护
   *
   * 更新区间位于库内数据尾部且区间内无除权事件时，沿用锚点因子只写新区间；
   * 其余情况（有事件、锚点因子缺失、区间之后已有数据、旧因子与沿用值不一致）全历史重算。
   */
  const refreshRangeFactors = (
    stockCode: string,
    bars: readonly DailyBarRow[],
    startDate: string,
    endDate: string
  ): { mode: 'incremental' | 'full'; written: number } => {
    if (bars.length === 0) {
      return { mode: 'incremental', written: 0 };
    }
    // 区间之后仍有已存日线：qfq 依赖未来事件，不能沿用锚点因子
    if (hasRawBarAfter(db, stockCode, endDate)) {
      rebuildFactorsFromRaw(stockCode);
      return { mode: 'full', written: 0 };
    }
    // 区间内（含锚点边界）出现除权事件：因子发生跳变
    const derived = deriveSohuFactors(toKlineItems(bars));
    if (derived.eventFactors.size > 0) {
      rebuildFactorsFromRaw(stockCode);
      return { mode: 'full', written: 0 };
    }
    // 锚点 = 本次请求覆盖的第一根日线（正常即区间前最后一根日线）
    const anchorDate = bars[0].tradeDate;
    const qfqBase = readAdjustFactorOnOrBefore(db, stockCode, 'qfq', anchorDate);
    const hfqBase = readAdjustFactorOnOrBefore(db, stockCode, 'hfq', anchorDate);
    if (qfqBase === null || hfqBase === null) {
      rebuildFactorsFromRaw(stockCode);
      return { mode: 'full', written: 0 };
    }
    // 旧因子与沿用值不一致：旧数据中的事件已被修正
    const existing = readAdjustFactorsInRange(db, stockCode, startDate, endDate);
    const mismatch = existing.some(
      row =>
        Math.abs(row.qfqFactor - qfqBase) > 1e-9 || Math.abs(row.hfqFactor - hfqBase) > 1e-9
    );
    if (mismatch) {
      rebuildFactorsFromRaw(stockCode);
      return { mode: 'full', written: 0 };
    }
    const rows = bars
      .filter(bar => bar.tradeDate >= startDate && bar.tradeDate <= endDate)
      .map(bar => ({ tradeDate: bar.tradeDate, qfqFactor: qfqBase, hfqFactor: hfqBase }));
    writeFactorRows(stockCode, rows, [], false);
    return { mode: 'incremental', written: rows.length };
  };

  /**
   * 更新单只证券的指定区间
   *
   * 锚点取该证券库内早于 startDate 的最后一根日线（仅作请求下界，不写库）；
   * 写入范围严格为 [startDate, endDate]；随后全历史重建因子、重建周/月线并做质量检查。
   */
  const updateSingleRange = async (
    security: MarketSecurityRow,
    startDate: string,
    endDate: string,
    reporter: RangeUpdateReporter,
    emit: (event: MarketKlineUpdateEvent) => void
  ): Promise<SingleRangeUpdateOutcome> => {
    let activeStep = 'prepare';
    try {
      const calendar = getCalendar();
      reporter.begin('prepare');
      const anchor =
        readLastRawDateBefore(db, security.code, startDate) ??
        previousTradingDay(calendar, startDate) ??
        startDate;
      reporter.done('prepare', { detail: `${startDate} ~ ${endDate}，锚点 ${anchor}` });

      activeStep = 'download';
      reporter.begin('download', `${anchor} ~ ${endDate}`);
      const resumed = await collectBarsWithResume(security, anchor, endDate, {
        usePrefetch: true,
        onProgress: progress => {
          emit({
            step: {
              id: 'download',
              status: 'running',
              count: progress.bars,
              detail: `已请求 ${progress.requests} 次`,
            },
            bars: progress.bars,
            latestDate: progress.lastDate,
          });
        },
      });
      // 锚点只作计算输入，不写库
      const bars = resumed.bars.filter(
        bar => bar.tradeDate >= startDate && bar.tradeDate <= endDate
      );
      reporter.done('download', { count: bars.length, detail: `请求 ${resumed.requests} 次` });

      activeStep = 'write';
      reporter.begin('write');
      if (bars.length > 0) {
        upsertDailyRaw(db, security.code, bars, DAILY_RAW_SOURCE, nowSec());
        try {
          closeSuspensionEventsForBars(
            db,
            security.code,
            bars.map(bar => bar.tradeDate),
            nowSec()
          );
        } catch (error) {
          log.warn(
            `关闭停牌事件失败（不阻断区间更新）: ${security.code} ${describeSyncError(error)}`
          );
        }
      }
      reporter.done('write', { count: bars.length });

      activeStep = 'factors';
      reporter.begin('factors');
      let factorDetail = '无新增日线，跳过';
      if (bars.length > 0) {
        const factorResult = refreshRangeFactors(
          security.code,
          resumed.bars,
          startDate,
          endDate
        );
        factorDetail =
          factorResult.mode === 'full'
            ? '按库内全历史重算'
            : `无事件，沿用锚点因子写入 ${factorResult.written} 条`;
      }
      reporter.done('factors', { detail: factorDetail });

      activeStep = 'periods';
      reporter.begin('periods');
      if (bars.length > 0) {
        rebuildDerivedPeriods(db, security.code, 'weekly', {
          fromDate: startDate,
          calendar,
          now: nowSec(),
        });
        rebuildDerivedPeriods(db, security.code, 'monthly', {
          fromDate: startDate,
          calendar,
          now: nowSec(),
        });
      }
      reporter.done('periods', {
        detail: bars.length > 0 ? '已重建受影响周/月线' : '无新增日线，跳过',
      });

      activeStep = 'quality';
      reporter.begin('quality');
      let issueCount = 0;
      if (bars.length > 0) {
        const suspensionIntervals = getSuspensionIntervals(endDate).get(security.code) ?? [];
        const issues = collectRawIssues(
          security,
          bars,
          { startDate, endDate },
          suspensionIntervals
        );
        recordIssues(issues);
        issueCount += issues.length;
      }
      // 缺口记录只覆盖用户区间：锚点区间不参与判定
      const clippedRanges = resumed.coveredRanges
        .map(range => ({
          start: range.start < startDate ? startDate : range.start,
          end: range.end > endDate ? endDate : range.end,
        }))
        .filter(range => range.start <= range.end);
      if (clippedRanges.length > 0) {
        const suspensionIntervals = getSuspensionIntervals(endDate).get(security.code) ?? [];
        issueCount += recordResumeGaps(
          security,
          { ...resumed, coveredRanges: clippedRanges },
          suspensionIntervals
        );
      }
      reporter.done('quality', { count: issueCount });

      return {
        barsWritten: bars.length,
        requests: resumed.requests,
        firstDate: bars.length > 0 ? bars[0].tradeDate : null,
        latestDate: bars.length > 0 ? bars[bars.length - 1].tradeDate : null,
        issueCount,
      };
    } catch (error) {
      reporter.fail(activeStep, describeSyncError(error));
      throw error;
    }
  };

  /**
   * 区间更新的批计划生成
   *
   * 与增量预取同一口径：按锚点分桶、50 只/批；这里只生成计划，不发起请求。
   * 批量不可用（开关关闭或缺批量接口）时返回空计划，由调用方降级为逐只单股请求。
   */
  const buildRangePrefetchPlans = (
    securities: readonly MarketSecurityRow[],
    startDate: string,
    endDate: string
  ): { plans: SohuBatchPlan[]; securityByCode: Map<string, MarketSecurityRow> } => {
    const securityByCode = new Map(securities.map(security => [security.code, security]));
    const getHistoryKlines = deps.sdk.getHistoryKlines;
    if (!SOHU_BATCH_ENABLED || !getHistoryKlines || securities.length === 0) {
      return { plans: [], securityByCode };
    }

    const calendar = getCalendar();
    const anchors = readLastRawDatesBefore(
      db,
      securities.map(security => security.code),
      startDate
    );
    const fallbackAnchor = previousTradingDay(calendar, startDate) ?? startDate;
    const tasks: SohuBatchTaskInput[] = securities.map(security => ({
      stockCode: security.code,
      firstMissingDate: startDate,
      anchorDate: anchors.get(security.code) ?? fallbackAnchor,
    }));
    const plans = buildSohuBatchPlans(tasks, calendar, endDate);
    if (plans.length === 0) {
      return { plans, securityByCode };
    }
    log.info(`区间更新批量预取计划: ${plans.length} 批，${securities.length} 只`);
    return { plans, securityByCode };
  };

  /**
   * 拉取单个批计划的区间日线，并只把这一批写入 runDailyBarCache
   *
   * 批次失败（重试耗尽或被停止）时不写缓存，对应证券在处理时直接走单股请求。
   * 返回本批中实际可请求的证券代码与请求次数。
   */
  const fetchRangeBatch = async (
    plan: SohuBatchPlan,
    securityByCode: Map<string, MarketSecurityRow>
  ): Promise<{ stockCodes: string[]; requests: number }> => {
    const getHistoryKlines = deps.sdk.getHistoryKlines;
    if (!SOHU_BATCH_ENABLED || !getHistoryKlines) {
      return { stockCodes: [], requests: 0 };
    }

    const stockCodes: string[] = [];
    const symbols: string[] = [];
    for (const code of plan.stockCodes) {
      const security = securityByCode.get(code);
      if (security) {
        stockCodes.push(security.code);
        symbols.push(sdkSymbol(security.code, security.exchange));
      }
    }
    if (symbols.length === 0) {
      return { stockCodes, requests: 0 };
    }

    let requests = 0;
    let succeeded = false;
    for (let attempt = 0; attempt <= SOHU_BATCH_MAX_RETRIES; attempt += 1) {
      if (stopped) {
        break;
      }
      try {
        requests += 1;
        const bySymbol = await limited(() =>
          getHistoryKlines(symbols, {
            period: 'daily',
            adjust: '',
            startDate: isoToYmd(plan.requestStartDate),
            endDate: isoToYmd(plan.endDate),
          })
        );
        for (const symbol of symbols) {
          runDailyBarCache.set(
            symbol,
            toDailyBars(bySymbol.get(symbol) ?? [], plan.requestStartDate, plan.endDate)
          );
        }
        succeeded = true;
        // debug 级别：只走 console 传输（dev 终端可见），文件传输保留 info 及以上
        log.debug(
          `区间更新批量预取成功（${symbols.length} 只，${plan.requestStartDate}~${plan.endDate}）`
        );
        break;
      } catch (error) {
        if (stopped || attempt >= SOHU_BATCH_MAX_RETRIES) {
          log.warn(
            `区间更新批量预取失败（${symbols.length} 只，${plan.requestStartDate}~${plan.endDate}），回退单股: ${describeSyncError(error)}`
          );
          break;
        }
        const retryAt = computeNextRetryAt({
          retryCount: attempt + 1,
          now: now(),
          retryAfterMs: extractRetryAfterMs(error),
          random,
        });
        const waitMs = Math.max(0, retryAt - now());
        log.warn(
          `区间更新批量预取失败（${symbols.length} 只），第 ${attempt + 1} 次重试将在 ${Math.round(
            waitMs / 1000
          )}s 后开始: ${describeSyncError(error)}`
        );
        while (!stopped) {
          const remaining = retryAt - now();
          if (remaining <= 0) {
            break;
          }
          await sleep(Math.min(remaining, 500));
        }
      }
    }

    if (!succeeded) {
      // 该批不写缓存，处理时直接发起单股请求
      for (const symbol of symbols) {
        runDailyBarCache.delete(symbol);
      }
    }
    return { stockCodes, requests };
  };

  /**
   * 失败处理：指数退避 + Retry-After
   *
   * `retry_count` 表示已完成的自动重试次数（0～3）；已重试 3 次后再失败即置 failed 且不再排期，
   * 因此「初始请求 + 3 次重试」共 4 次请求。
   */
  const handleFailure = (task: MarketTaskRow, error: unknown): void => {
    // 展开 fetch/SDK 异常的 cause 链，避免日志里只有 "fetch failed"
    const message = describeSyncError(error);
    lastError = message;
    const retryAfterMs = extractRetryAfterMs(error);

    if (task.retryCount >= MAX_AUTO_RETRIES) {
      markTaskRetry(
        db,
        task.taskKey,
        { retryCount: MAX_AUTO_RETRIES, nextRetryAt: null, error: message },
        nowSec()
      );
      log.warn(`任务失败且已达最大重试次数: ${task.taskKey} - ${message}`);
      return;
    }

    const retryCount = task.retryCount + 1;
    const nextRetryAt = computeNextRetryAt({
      retryCount,
      now: now(),
      retryAfterMs,
      random,
    });
    markTaskRetry(db, task.taskKey, { retryCount, nextRetryAt, error: message }, nowSec());
    log.warn(
      `任务失败，安排第 ${retryCount} 次自动重试: ${task.taskKey}（${Math.round(
        (nextRetryAt - now()) / 1000
      )}s 后）- ${message}`
    );
  };

  /** 执行单个任务（不抛出：异常转换为任务状态） */
  const executeTask = async (task: MarketTaskRow): Promise<void> => {
    if (stopped) {
      return;
    }
    current = { taskKey: task.taskKey, stockCode: task.stockCode };
    try {
      if (
        (MARKET_LEVEL_KINDS as readonly string[]).includes(task.dataKind) ||
        task.dataKind === 'calendar'
      ) {
        await runMarketTask(task.dataKind);
        markTaskSuccess(db, task.taskKey, localTodayIso(now()), nowSec());
      } else {
        const lastSuccessDate = await runDailyTask(task);
        markTaskSuccess(db, task.taskKey, lastSuccessDate, nowSec());
      }
    } catch (error) {
      handleFailure(task, error);
    } finally {
      current = null;
    }
  };

  /** 同步结束：写控制状态、完成时间与轻量快照 */
  const finish = (counts: MarketTaskCounts): void => {
    const mode = readMode() ?? 'full';
    const state: MarketSyncState = counts.failed > 0 ? 'failed' : 'completed';
    const entries: Record<string, string | number> = { [META_CONTROL_STATE]: state };
    if (state === 'completed') {
      if (mode === 'full') {
        entries[META_LAST_FULL] = nowSec();
      } else if (mode === 'incremental') {
        entries[META_LAST_INCREMENTAL] = nowSec();
      } else {
        entries[META_LAST_UNIVERSE] = nowSec();
      }
    }
    setMarketMeta(entries, db);
    summaryCache = null;
    log.info(
      `行情库同步结束（${mode} / ${state}）: 共 ${counts.total}，成功 ${counts.success}，失败 ${counts.failed}`
    );
    if (deps.exportSnapshot) {
      try {
        deps.exportSnapshot();
      } catch (error) {
        log.warn(`行情库轻量快照导出失败: ${String(error)}`);
      }
    }
  };

  /** 调度主循环 */
  const runScheduler = async (): Promise<void> => {
    const concurrency = clampConcurrency(readMetaNumber(META_CONCURRENCY, deps.concurrency));
    const rps = clampRequestsPerSecond(readMetaNumber(META_RPS, deps.requestsPerSecond));
    const intervalMs = intervalMsForRps(rps);
    // 批量预取可能已提前创建限速器；复用它，避免预取与调度各用一套节奏
    if (!limiter) {
      limiter = createPacedRateLimiter({ intervalMs, now, sleep });
    }
    log.info(`行情库同步启动: 并发 ${concurrency}，速率 ${rps} req/s（最小间隔 ${intervalMs}ms）`);

    try {
      for (;;) {
        if (stopped) {
          return;
        }
        await runWorkerPool<MarketTaskRow>({
          concurrency,
          shouldContinue: () => !stopped,
          claim: () => claimNextTask(db, now()),
          run: executeTask,
        });
        if (stopped) {
          return;
        }

        const counts = countTasks(db);
        if (counts.pending > 0) {
          continue;
        }
        const retryAt = nextScheduledRetryAt(db);
        if (retryAt !== null) {
          // 等到最近的自动重试到期（最多 2 秒一段，便于及时响应停止）
          const wait = Math.min(Math.max(retryAt - now(), 20), 2000);
          await sleep(wait);
          continue;
        }
        finish(counts);
        return;
      }
    } finally {
      limiter = null;
      current = null;
    }
  };

  const startScheduler = (): void => {
    if (schedulerPromise) {
      return;
    }
    stopped = false;
    schedulerPromise = runScheduler()
      .catch(error => {
        const message = describeSyncError(error);
        lastError = message;
        log.error(`行情库同步调度异常: ${message}`);
        setMarketMeta({ [META_CONTROL_STATE]: 'failed' }, db);
      })
      .finally(() => {
        schedulerPromise = null;
      });
  };

  /** 首次全量：先跑证券池，再幂等生成日线任务；日历需由用户提前手动更新 */
  const bootstrapFullBackfill = async (): Promise<MarketSyncControlResult> => {
    if (getCalendar().length === 0) {
      return { success: false, error: '交易日历为空，请先更新交易日历' };
    }
    insertPendingTasks(db, marketLevelTasks(), nowSec());

    for (const kind of MARKET_LEVEL_KINDS) {
      const taskKey = buildTaskKey(null, kind);
      const existing = getTask(db, taskKey);
      if (existing && existing.status === 'success') {
        continue;
      }
      const task: MarketTaskRow = existing ?? {
        taskKey,
        stockCode: null,
        dataKind: kind,
        lastSuccessDate: null,
        status: 'pending',
        retryCount: 0,
        nextRetryAt: null,
        lastError: null,
      };
      await executeTask(task);
    }

    if (countSecurities(db) === 0) {
      return { success: false, error: '证券池同步失败：未获取到任何证券，请检查网络或稍后重试' };
    }
    const securityCount = countSecurities(db);
    const inserted = ensureDailyTasksForAllSecurities();
    log.info(`全量回填任务已生成: 新增 ${inserted} 个（证券 ${securityCount} 只，每只 1 个日线任务）`);
    return { success: true };
  };

  /**
   * 幂等补建缺失的日线任务（覆盖全量回填后新上市的证券）
   * @returns 新增任务数
   */
  const ensureDailyTasksForAllSecurities = (): number => {
    const securities = listSecurities(db);
    if (securities.length === 0) {
      return 0;
    }
    return insertPendingTasks(
      db,
      securities.flatMap(security =>
        DAILY_KINDS.map(kind => ({ stockCode: security.code, dataKind: kind }))
      ),
      nowSec()
    );
  };

  /**
   * 增量补跑需要重置的任务键。
   * 只取真实缺口；停牌覆盖任务保留断点，但不发请求。
   */
  const computeIncrementalTaskKeys = (summary: MarketIncrementalSummary): string[] =>
    summary.realGapTaskKeys;

  const service: MarketSyncService = {
    getStatus(): MarketSyncStatus {
      const counts = countTasks(db);
      const state = readState();
      const mode = readMode();
      const calendar = getCalendar();
      const latest = latestTradingDay(calendar, localTodayIso(now()));

      let earliestMissingDate: string | null = null;
      let incrementalTaskCount = 0;
      let suspensionCoveredTaskCount = 0;
      let suspensionCoveredEarliestDate: string | null = null;
      if (latest) {
        const summary = getIncrementalSummary(latest);
        incrementalTaskCount = summary.behindCount;
        suspensionCoveredTaskCount = summary.suspensionCoveredTaskCount;
        suspensionCoveredEarliestDate = summary.suspensionCoveredEarliestDate;
        earliestMissingDate = summary.earliestGapStart;
      }
      const suspensionStatus = latest
        ? suspension.getStatus(latest)
        : suspension.getStatus();

      const securityCache = new Map<string, string | null>();
      const nameOf = (code: string | null): string | null => {
        if (!code) {
          return null;
        }
        if (!securityCache.has(code)) {
          securityCache.set(code, getSecurity(db, code)?.name ?? null);
        }
        return securityCache.get(code) ?? null;
      };

      const failedTasks: MarketFailedTask[] = listFailedTasks(db, 50).map(row => ({
        taskKey: row.taskKey,
        stockCode: row.stockCode,
        stockName: nameOf(row.stockCode),
        dataKind: row.dataKind as MarketDataKind,
        retryCount: row.retryCount,
        lastError: row.lastError,
        nextRetryAt: row.nextRetryAt === null ? null : new Date(row.nextRetryAt).toISOString(),
      }));

      return {
        state,
        mode,
        total: counts.total,
        pending: counts.pending,
        running: counts.running,
        success: counts.success,
        failed: counts.failed,
        earliestMissingDate,
        latestTradeDate: latest,
        incrementalTaskCount,
        suspendedCount: suspensionStatus.suspendedCount,
        newlySuspendedCount: suspensionStatus.newlySuspendedCount,
        resumedCount: suspensionStatus.resumedCount,
        suspensionCoveredTaskCount,
        suspensionCoveredEarliestDate,
        suspensionDataState: suspensionStatus.dataState,
        suspensionDataUpdatedAt: suspensionStatus.updatedAt,
        currentTaskKey: current?.taskKey ?? null,
        currentStockCode: current?.stockCode ?? null,
        currentStockName: nameOf(current?.stockCode ?? null),
        lastError: lastFailedError(db) ?? lastError,
        updatedAt: new Date(now()).toISOString(),
        failedTasks,
      };
    },

    getPendingTasks(): MarketPendingTaskItem[] {
      const latest = getLatestTradeDate();
      if (!latest) {
        return [];
      }
      const summary = getIncrementalSummary(latest);
      if (summary.realGapTaskKeys.length === 0) {
        return [];
      }

      // 一次性读取在市证券，避免对每只证券单独执行点查询
      const securityByCode = new Map(
        listSecurities(db, { activeOnly: true }).map(item => [item.code, item])
      );
      const items: MarketPendingTaskItem[] = summary.realGapTaskKeys.map(taskKey => {
        const stockCode = taskKey.split(':')[0] ?? '';
        const security = securityByCode.get(stockCode);
        return {
          taskKey,
          stockCode,
          stockName: security?.name ?? null,
          securityType: security?.type ?? null,
          lastSuccessDate: summary.anchorByTaskKey[taskKey] ?? null,
          firstMissingDate: summary.gapStartByTaskKey[taskKey] ?? null,
        };
      });

      // 股票在前、基金在后；组内断点最旧的优先，同日期按代码
      const typeRank = (item: MarketPendingTaskItem): number =>
        item.securityType === 'FUND' ? 1 : 0;
      items.sort((left, right) => {
        const typeOrder = typeRank(left) - typeRank(right);
        if (typeOrder !== 0) {
          return typeOrder;
        }
        const leftAnchor = left.lastSuccessDate ?? '';
        const rightAnchor = right.lastSuccessDate ?? '';
        if (leftAnchor !== rightAnchor) {
          return leftAnchor < rightAnchor ? -1 : 1;
        }
        return left.stockCode.localeCompare(right.stockCode);
      });
      return items;
    },

    async start(): Promise<MarketSyncControlResult> {
      if (schedulerPromise) {
        const mode = readMode();
        if (mode === 'incremental') {
          return { success: false, error: '增量更新正在进行中，请等待完成后再执行全量回填' };
        }
        if (mode === 'universe') {
          return { success: false, error: '刷新证券池正在进行中，请等待完成后再执行全量回填' };
        }
        return { success: true };
      }

      try {
        runDailyBarCache.clear();
        if (countDailyTasks(db) === 0) {
          setControl('running', 'full');
          const result = await bootstrapFullBackfill();
          if (!result.success) {
            setMarketMeta({ [META_CONTROL_STATE]: 'failed' }, db);
            lastError = result.error ?? null;
            return result;
          }
        } else {
          // 断点续跑：running 回退 pending，控制状态置 running 后继续
          resetInterruptedTasks(db, nowSec());
          setControl('running', readMode() === 'incremental' ? 'incremental' : 'full');
          // 全量回填后新上市的证券没有任务，这里幂等补建（不重复、不影响已完成股票）
          const inserted = ensureDailyTasksForAllSecurities();
          if (inserted > 0) {
            log.info(`补充新增证券的日线任务: ${inserted} 个`);
          }
          // 中断的增量续跑：与 incremental() 一样先批量预取，避免退化为逐股请求
          if (readMode() === 'incremental') {
            const latest = getLatestTradeDate();
            if (latest) {
              await prefetchIncrementalBars(latest, getIncrementalSummary(latest));
              // 续跑前清理遗留的非真实缺口 pending（含停牌覆盖任务）
              clearCoveredPendingTasks();
            }
          }
        }
        startScheduler();
        return { success: true };
      } catch (error) {
        const message = describeSyncError(error);
        lastError = message;
        setMarketMeta({ [META_CONTROL_STATE]: 'failed' }, db);
        log.error(`启动全量回填失败: ${message}`);
        return { success: false, error: message };
      }
    },

    async incremental(): Promise<MarketSyncControlResult> {
      if (schedulerPromise) {
        const mode = readMode();
        return {
          success: false,
          error:
            mode === 'full'
              ? '全量回填尚未完成，无法执行增量更新'
              : mode === 'universe'
                ? '刷新证券池尚未完成，无法执行增量更新'
                : '增量更新正在进行中',
        };
      }

      try {
        runDailyBarCache.clear();
        const latest = getLatestTradeDate();
        if (!latest) {
          return { success: false, error: '交易日历为空，请先更新交易日历' };
        }

        // 增量前做一次有界刷新；失败不阻断行情下载，缺失统计会保守回退。
        try {
          const refreshResult = await suspension.refresh(latest);
          if (!refreshResult.success) {
            log.warn(`增量前刷新停复牌数据失败，按保守口径继续: ${refreshResult.error ?? '未知错误'}`);
          }
        } catch (error) {
          log.warn(`增量前刷新停复牌数据异常，按保守口径继续: ${describeSyncError(error)}`);
        }

        const summary = getIncrementalSummary(latest);
        const mode = readMode();
        if (summary.activeTaskCount === 0) {
          return { success: false, error: '尚未生成日线任务，请先执行全量回填' };
        }
        // 全量回填后新上市的证券没有任务：必须先继续全量回填补齐历史（一证券一个日线任务）
        if (summary.activeTaskCount < countSecurities(db, true)) {
          return { success: false, error: '存在尚未生成日线任务的证券，请先执行全量回填' };
        }
        if (summary.missingLastSuccess > 0) {
          return { success: false, error: '存在尚未完成的全量回填任务，请先完成全量回填' };
        }
        // pending 只在全量模式下代表全量未完成；增量模式下是可恢复的执行断点
        if (countUnfinishedDailyTasks(db) > 0 && mode !== 'incremental') {
          return { success: false, error: '存在尚未完成的全量回填任务，请先完成全量回填' };
        }
        if (mode === 'incremental') {
          clearCoveredPendingTasks();
        }
        if (summary.behindCount === 0) {
          return { success: true };
        }

        const taskKeys = computeIncrementalTaskKeys(summary);
        if (taskKeys.length === 0) {
          return { success: true };
        }
        await prefetchIncrementalBars(latest, summary);
        setTasksPending(db, taskKeys, nowSec());
        summaryCache = null;
        setControl('running', 'incremental');
        startScheduler();
        log.info(`增量补跑启动: ${taskKeys.length} 个任务，终点 ${latest}`);
        return { success: true };
      } catch (error) {
        const message = describeSyncError(error);
        lastError = message;
        log.error(`启动增量补跑失败: ${message}`);
        return { success: false, error: message };
      }
    },

    async refreshUniverse(): Promise<MarketSyncControlResult> {
      if (schedulerPromise) {
        return { success: false, error: '同步正在进行中，请等待完成后再刷新证券池' };
      }

      try {
        const taskKeys = UNIVERSE_TASK_KINDS.map(kind => buildTaskKey(null, kind));
        insertPendingTasks(
          db,
          UNIVERSE_TASK_KINDS.map(kind => ({ stockCode: null, dataKind: kind })),
          nowSec()
        );
        setTasksPending(db, taskKeys, nowSec());
        setControl('running', 'universe');

        for (const taskKey of taskKeys) {
          const task = getTask(db, taskKey);
          if (!task) {
            throw new Error(`证券池任务不存在: ${taskKey}`);
          }
          await executeTask(task);
          const finished = getTask(db, taskKey);
          if (finished?.status !== 'success') {
            const message = finished?.lastError ?? '证券池任务失败';
            lastError = message;
            setMarketMeta({ [META_CONTROL_STATE]: 'failed' }, db);
            log.error(`刷新证券池失败: ${message}`);
            return { success: false, error: message };
          }
        }

        const inserted = ensureDailyTasksForAllSecurities();
        if (inserted > 0) {
          log.info(`刷新证券池后补建日线任务: ${inserted} 个`);
        }
        // 调度器会领取所有 pending 日线任务，启动前先排除非真实缺口（含停牌覆盖）
        clearCoveredPendingTasks();
        startScheduler();
        return { success: true };
      } catch (error) {
        const message = describeSyncError(error);
        lastError = message;
        setMarketMeta({ [META_CONTROL_STATE]: 'failed' }, db);
        log.error(`刷新证券池失败: ${message}`);
        return { success: false, error: message };
      }
    },

    async refreshCalendar(): Promise<MarketCalendarRefreshResult> {
      try {
        const written = await syncTradingCalendar(db, {
          fetchText: limitedFetch,
          sdk: limitedSdk(),
          now,
        });
        invalidateTradingCalendarCache();
        return { success: true, written };
      } catch (error) {
        const message = describeSyncError(error);
        log.error(`交易日历更新失败: ${message}`);
        return { success: false, error: message };
      }
    },

    async refreshSecuritiesDirect(
      onStep?: (step: SecuritiesRefreshStepUpdate) => void
    ): Promise<SecuritiesRefreshResult> {
      try {
        const result = await syncSecuritiesUniverse(
          db,
          { fetchText: limitedFetch, sdk: limitedSdk(), now, onStep },
          'all'
        );
        return { success: true, total: result.total, active: result.active };
      } catch (error) {
        const message = describeSyncError(error);
        log.error(`直连更新证券名录失败: ${message}`);
        return { success: false, error: message };
      }
    },

    async updateKlineRange(
      request: MarketKlineUpdateRequest,
      onEvent?: (event: MarketKlineUpdateEvent) => void
    ): Promise<MarketKlineUpdateResult> {
      const emit = (event: MarketKlineUpdateEvent): void => {
        onEvent?.(event);
      };
      const reporter = createRangeReporter(emit);
      const result: MarketKlineUpdateResult = {
        success: false,
        scope: request.scope,
        barsWritten: 0,
        requests: 0,
        firstDate: null,
        latestDate: null,
        issueCount: 0,
      };

      let activeStep = 'prepare';
      try {
        reporter.begin('prepare');
        if (request.startDate > request.endDate) {
          throw new Error('起始日期不能晚于截止日期');
        }
        const calendar = getCalendar();
        if (calendar.length === 0) {
          throw new Error('交易日历为空，请先更新交易日历');
        }
        const latest = latestTradingDay(calendar, localTodayIso(now()));
        if (!latest) {
          throw new Error('无法确定最新交易日');
        }
        // 截止日收敛到最新交易日，避免向数据源请求未来日期
        const endDate = request.endDate > latest ? latest : request.endDate;
        if (request.startDate > endDate) {
          throw new Error('起始日期不能晚于最新交易日');
        }

        const universe = request.universe ?? 'active';
        const universeLabel = universe === 'delisted' ? '退市' : '在市';

        let targets: MarketSecurityRow[];
        if (request.scope === 'stock') {
          const code = request.stockCode ?? '';
          const security = getSecurity(db, code);
          if (!security) {
            throw new Error(`证券不存在: ${code}`);
          }
          targets = [security];
        } else if (universe === 'delisted') {
          targets = listSecurities(db, { delistedOnly: true });
        } else {
          targets = listSecurities(db, { activeOnly: true });
        }
        if (targets.length === 0) {
          throw new Error(`没有可更新的${universeLabel}证券`);
        }
        result.totalSecurities = targets.length;
        reporter.done('prepare', {
          detail: `${request.startDate} ~ ${endDate}，共 ${targets.length} 只${universeLabel}证券`,
        });

        // 批量缓存只服务本次更新；IPC 层已保证不与行情库调度并发
        runDailyBarCache.clear();

        let processed = 0;
        let successCount = 0;
        let failedCount = 0;
        let barsTotal = 0;
        let requestsTotal = 0;
        let issueTotal = 0;
        let firstDate: string | null = null;
        let latestDate: string | null = null;
        const failures: MarketKlineUpdateFailure[] = [];

        /** 处理单只证券；结束后立即释放该只的批量缓存，避免全市场缓存累积 */
        const processTarget = async (target: MarketSecurityRow): Promise<void> => {
          emit({
            total: targets.length,
            processed,
            successCount,
            failedCount,
            currentStockCode: target.code,
            currentStockName: target.name,
            bars: barsTotal,
            firstDate,
            latestDate,
          });

          try {
            const outcome = await updateSingleRange(
              target,
              request.startDate,
              endDate,
              reporter,
              emit
            );
            successCount += 1;
            barsTotal += outcome.barsWritten;
            requestsTotal += outcome.requests;
            issueTotal += outcome.issueCount;
            if (outcome.firstDate && (firstDate === null || outcome.firstDate < firstDate)) {
              firstDate = outcome.firstDate;
            }
            if (outcome.latestDate && (latestDate === null || outcome.latestDate > latestDate)) {
              latestDate = outcome.latestDate;
            }
          } catch (error) {
            failedCount += 1;
            const message = describeSyncError(error);
            if (failures.length < 20) {
              failures.push({ stockCode: target.code, stockName: target.name, error: message });
            }
            log.warn(`区间更新失败: ${target.code} ${target.name} - ${message}`);
          } finally {
            // 无论成功失败都断开引用，内存只驻留当前批
            runDailyBarCache.delete(sdkSymbol(target.code, target.exchange));
          }

          processed += 1;
          emit({
            total: targets.length,
            processed,
            successCount,
            failedCount,
            currentStockCode: target.code,
            currentStockName: target.name,
            bars: barsTotal,
            firstDate,
            latestDate,
          });
        };

        /** 逐只顺序处理；停止信号只在两只之间检查，不打断进行中的写入 */
        const processTargets = async (list: readonly MarketSecurityRow[]): Promise<void> => {
          for (const target of list) {
            if (stopped) {
              return;
            }
            await processTarget(target);
          }
        };

        if (request.scope === 'market') {
          activeStep = 'download';
          reporter.begin('download', `批量预取 ${targets.length} 只`);
          const { plans, securityByCode } = buildRangePrefetchPlans(
            targets,
            request.startDate,
            endDate
          );
          if (plans.length === 0) {
            // 批量能力不可用：保持原有降级，逐只发起单股请求
            await processTargets(targets);
          } else {
            // 按批预取并即时处理：同一时刻只缓存当前一批，处理完即释放
            for (let index = 0; index < plans.length; index += 1) {
              if (stopped) {
                break;
              }
              const fetched = await fetchRangeBatch(plans[index], securityByCode);
              requestsTotal += fetched.requests;
              emit({
                step: {
                  id: 'download',
                  status: 'running',
                  detail: `批量预取 ${index + 1}/${plans.length} 批，已请求 ${requestsTotal} 次`,
                },
                requests: requestsTotal,
              });
              const batchTargets = fetched.stockCodes
                .map(code => securityByCode.get(code))
                .filter((security): security is MarketSecurityRow => security !== undefined);
              await processTargets(batchTargets);
            }
          }
        } else {
          await processTargets(targets);
        }

        result.processed = processed;
        result.successCount = successCount;
        result.failedCount = failedCount;
        result.barsWritten = barsTotal;
        result.requests = requestsTotal;
        result.issueCount = issueTotal;
        result.firstDate = firstDate;
        result.latestDate = latestDate;
        result.failed = failures;
        result.success = failedCount === 0 && processed === targets.length;
        if (!result.success) {
          result.error =
            failures.length > 0
              ? `${failedCount} 只更新失败，示例：${failures[0].stockCode} ${failures[0].error}`
              : '更新未完成';
        }
        return result;
      } catch (error) {
        const message = describeSyncError(error);
        reporter.fail(activeStep, message);
        result.success = false;
        result.error = message;
        return result;
      }
    },

    async retryFailed(): Promise<MarketSyncControlResult> {
      if (schedulerPromise) {
        return { success: false, error: '同步正在运行，请等待当前任务结束后再重试失败任务' };
      }
      try {
        const counts = countTasks(db);
        if (counts.failed === 0) {
          return { success: true };
        }
        const reset = resetFailedTasks(db, now());
        log.info(`重试失败任务: 重置 ${reset} 个任务`);
        if (reset === 0) {
          return { success: true };
        }
        setControl('running', readMode() === 'incremental' ? 'incremental' : 'full');
        clearCoveredPendingTasks();
        startScheduler();
        return { success: true };
      } catch (error) {
        const message = describeSyncError(error);
        lastError = message;
        log.error(`重试失败任务失败: ${message}`);
        return { success: false, error: message };
      }
    },

    getSuspensionStatus(): MarketSuspensionStatus {
      const latest = getLatestTradeDate();
      return suspension.getStatus(latest ?? undefined);
    },

    refreshSuspensions(): Promise<MarketSyncControlResult> {
      return suspension.refresh();
    },

    recover(): void {
      const reset = resetInterruptedTasks(db, nowSec());
      summaryCache = null;
      current = null;
      lastError = null;
      if (reset > 0) {
        log.info(`行情库同步恢复: ${reset} 个 running 任务回退为 pending，等待用户继续`);
      }
    },

    stop(): void {
      stopped = true;
      current = null;
      log.info('行情库同步调度已停止');
    },

    isRunning(): boolean {
      return schedulerPromise !== null;
    },
  };

  return service;
}

let singleton: MarketSyncService | null = null;

/**
 * 获取生产环境同步服务单例（首次调用时绑定真实 SDK 与行情库连接）
 */
export function getMarketSyncService(): MarketSyncService {
  if (!singleton) {
    const db = getMarketDb();
    // SDK 内部限流与服务层滑动窗口取同一份 meta 配置，避免某一层成为隐形瓶颈
    const configuredRps = getMarketMeta(META_RPS, db);
    const sdkRps = configuredRps === null ? undefined : Number(configuredRps);

    const klineClient = createSohuKlineClient({
      // 批量响应里的异常条目只跳过自身，这里留一条可定位的日志
      onSkippedEntry: (code, status, msg) => {
        log.warn(
          `搜狐批量响应跳过异常条目: ${code || '(缺少 code)'} status=${String(status)} ${
            msg ? `msg=${msg}` : ''
          }`.trim()
        );
      },
    });
    const fetchText = createDefaultFetchText();
    const suspension = createMarketSuspensionService({
      db,
      provider: createEastmoneySuspensionProvider({ fetchText }),
    });

    singleton = createMarketSyncService({
      db,
      sdk: createMarketSdkClient({
        requestsPerSecond: clampRequestsPerSecond(sdkRps ?? undefined),
        klineClient,
      }),
      fetchText,
      suspension,
      // 同步结束只导出元数据快照：全市场因子可达千万行，全量导出会占用大量内存与磁盘
      exportSnapshot: () => {
        exportMarketSnapshot(db, undefined, { includeFactorRows: false });
      },
    });
  }
  return singleton;
}

/**
 * 进程启动恢复：running → pending，控制状态 idle（不自动继续）
 */
export function recoverInterruptedMarketSync(): void {
  getMarketSyncService().recover();
}

/**
 * 应用退出时停止调度
 */
export function stopMarketDataSync(): void {
  if (singleton) {
    singleton.stop();
  }
}
