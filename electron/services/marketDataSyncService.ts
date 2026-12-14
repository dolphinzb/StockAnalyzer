/**
 * 全市场行情库直连更新服务
 *
 * 职责：
 * - 指定区间直接更新原始日线、复权因子、周/月派生与质量异常记录
 * - 直连刷新证券名录与交易日历
 * - 停复牌数据查询与刷新
 *
 * 不维护任务表、断点、重试队列或同步控制状态；请求仍走服务内限速器。
 */

import log from 'electron-log';
import { getMarketDb, getMarketMeta, setMarketMeta, type MarketDatabase } from '../marketDatabase';
import type {
  MarketCalendarRefreshResult,
  MarketKlineUpdateEvent,
  MarketKlineUpdateFailure,
  MarketKlineUpdateRequest,
  MarketKlineUpdateResult,
  MarketKlineUpdateStepUpdate,
  MarketSuspensionStatus,
  MarketSyncControlResult,
  SecuritiesRefreshResult,
  SecuritiesRefreshStepUpdate,
} from '../../shared/types';
import {
  closeSuspensionEventsForBars,
  countSecurities,
  getSecurity,
  getSuspensionEventsRevision,
  hasRawBarAfter,
  insertQualityIssues,
  listSecurities,
  readAdjustFactorOnOrBefore,
  readAdjustFactorsInRange,
  readDailyRaw,
  readLastRawDateBefore,
  readLastRawDatesBefore,
  readLatestAdjustFactor,
  rebuildDerivedPeriods,
  replaceAdjustFactors,
  upsertAdjustFactors,
  upsertDailyRaw,
  type MarketDailyRawRow,
  type MarketFactorRow,
  type MarketSecurityRow,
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
  clampRequestsPerSecond,
  computeBackoffDelay,
  createPacedRateLimiter,
  intervalMsForRps,
  isoToYmd,
  latestTradingDay,
  localTodayIso,
  nextTradingDay,
  previousTradingDay,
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
  type SuspensionInterval,
  type SuspensionIntervalSource,
} from './marketSuspensionPolicy';

/** 原始日线数据源标识 */
export const DAILY_RAW_SOURCE = 'sohu_hisHq';
/** 区间续拉的请求次数与逐日探测预算（防御性上限） */
const GAP_RESUME_MAX_REQUESTS = 30;
const GAP_RESUME_MAX_DAILY_PROBES = 250;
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
  /** 请求速率覆盖（仍会被 clampRequestsPerSecond 收敛） */
  requestsPerSecond?: number;
}

/** 行情库直连服务对外接口 */
export interface MarketSyncService {
  /** 直接更新交易日历：不写任务表、不启动调度器 */
  refreshCalendar(): Promise<MarketCalendarRefreshResult>;
  /** 直连抓取证券名录并写入本地库 */
  refreshSecuritiesDirect(
    onStep?: (step: SecuritiesRefreshStepUpdate) => void
  ): Promise<SecuritiesRefreshResult>;
  /** 全市场或单只证券指定区间直接更新 */
  updateKlineRange(
    request: MarketKlineUpdateRequest,
    onEvent?: (event: MarketKlineUpdateEvent) => void
  ): Promise<MarketKlineUpdateResult>;
  /** 查询当日停复牌状态 */
  getSuspensionStatus(): MarketSuspensionStatus;
  /** 按需刷新停复牌数据 */
  refreshSuspensions(): Promise<MarketSyncControlResult>;
}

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
        const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'), Date.now());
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

/** 把 Retry-After 的秒数字符串或 HTTP 日期解析为毫秒 */
function parseRetryAfterMs(value: unknown, now: number = Date.now()): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value * 1000);
  }
  if (typeof value !== 'string' || value.trim() === '') {
    return null;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.floor(seconds * 1000);
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : Math.max(0, parsed - now);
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
  const parsedDirect = parseRetryAfterMs(candidate.retryAfter);
  if (parsedDirect !== null) {
    return parsedDirect;
  }
  const header = candidate.headers?.['retry-after'] ?? candidate.headers?.['Retry-After'];
  const parsedHeader = parseRetryAfterMs(header);
  if (parsedHeader !== null) {
    return parsedHeader;
  }
  const detail = candidate.details?.retryAfter ?? candidate.details?.retryAfterMs;
  return parseRetryAfterMs(detail);
}

/** 计算批量预取失败后的下次重试时间（指数退避 + Retry-After 取较大值） */
function computeNextRetryAt(options: {
  retryCount: number;
  now: number;
  retryAfterMs?: number | null;
  random?: () => number;
}): number {
  const delay = computeBackoffDelay(options.retryCount, options.random);
  const retryAfter = options.retryAfterMs && options.retryAfterMs > 0 ? options.retryAfterMs : 0;
  return options.now + Math.max(delay, retryAfter);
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
  const random = Math.random;
  const suspension = deps.suspension ?? createUnavailableSuspensionService();

  let limiter: RateLimiter | null = null;
  /** 直连更新不提供取消；保留该信号供既有流程判断，恒为 false */
  const stopped = false;
  const nowSec = (): number => Math.floor(now() / 1000);
  /** 本次区间更新的批量日线缓存 */
  const runDailyBarCache = new Map<string, DailyBarRow[]>();

  const getCalendar = (): string[] => getTradingCalendarCached(db);

  /** 读取停复牌快照；服务未注入时返回不可用状态 */
  const getSuspensionSnapshot = (latestTradeDate: string): SuspensionSnapshotView =>
    suspension.getSnapshot(latestTradeDate);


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

  /** 确保限速器已创建；批量预取发生在调度器启动前，不能依赖 runScheduler 初始化 */
  const ensureLimiter = (): RateLimiter => {
    if (!limiter) {
      const rps = clampRequestsPerSecond(deps.requestsPerSecond);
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


  /** 拉取某证券原始日线（复权因子由本地推导，不再按复权类型发请求） */
  const fetchBars = async (
    security: MarketSecurityRow,
    startDate: string,
    endDate: string,
    options: { cache?: boolean; usePrefetch?: boolean } = {}
  ): Promise<DailyBarRow[]> => {
    const symbol = sdkSymbol(security.code, security.exchange);
    const useCache = options.cache ?? true;
    // 直连更新默认不使用预取缓存；仅全市场区间更新显式开启
    const prefetchEnabled = options.usePrefetch ?? false;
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

  const service: MarketSyncService = {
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
            // 任务体系下线后失败清单是唯一线索，全量收集，不设条数上限
            failures.push({ stockCode: target.code, stockName: target.name, error: message });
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
              ? `${failedCount} 只更新失败，详见失败清单`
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


    getSuspensionStatus(): MarketSuspensionStatus {
      const latest = getLatestTradeDate();
      return suspension.getStatus(latest ?? undefined);
    },

    refreshSuspensions(): Promise<MarketSyncControlResult> {
      return suspension.refresh();
    },
  };

  return service;
}

let singleton: MarketSyncService | null = null;

/** 获取生产环境直连服务单例（首次调用时绑定真实 SDK 与行情库连接） */
export function getMarketSyncService(): MarketSyncService {
  if (!singleton) {
    const db = getMarketDb();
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
      sdk: createMarketSdkClient({ klineClient }),
      fetchText,
      suspension,
    });
  }
  return singleton;
}
