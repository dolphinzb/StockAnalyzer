/**
 * 全市场同步策略原语（纯函数 / 可注入时钟，便于单测）
 *
 * 覆盖：并发与 RPS 上限、1 秒滑动窗口限速、指数退避与 Retry-After、
 * 交易日推进、任务键生成。本模块不依赖 electron 运行时。
 */

/** 全量回填统一起点（早于 A 股首个交易日，由数据源按上市日截断） */
export const BACKFILL_START_DATE = '19900101';

/**
 * 并发默认值与上限
 *
 * 全量回填约 1.7 万个任务，并发太小会显著拉长总耗时；并发只负责同时在途的任务数，
 * 真实请求速率仍由下方滑动窗口独立约束。
 */
export const DEFAULT_CONCURRENCY = 10;
export const MAX_CONCURRENCY = 15;

/**
 * 请求速率默认值与上限（req/s）
 *
 * 默认 3 req/s，对应 333ms 最小请求间隔。
 * 注意：HTTP 请求由匀速限流器按最小间隔放行，而不是允许短时突发。
 * 上限 20 保留为可配置天花板。
 */
export const DEFAULT_RPS = 3;
export const MAX_RPS = 20;

/** 自动重试：最多 3 次重试（初始请求 + 3 次重试） */
export const MAX_AUTO_RETRIES = 3;
/** 退避基础延迟 1000ms，指数因子 2，上限 60000ms，抖动 0～500ms */
export const BASE_RETRY_DELAY_MS = 1000;
export const RETRY_BACKOFF_FACTOR = 2;
export const MAX_RETRY_DELAY_MS = 60000;
export const RETRY_JITTER_MS = 500;

/** 1 秒滑动窗口的窗口长度 */
export const RATE_WINDOW_MS = 1000;

/** 默认最小请求间隔：333ms，对应 3 req/s */
export const DEFAULT_REQUEST_INTERVAL_MS = 333;

/** 搜狐批量预取：每批最多证券数（实测 50 只/批稳定返回） */
export const SOHU_BATCH_SIZE = 50;
/** 搜狐批量预取代码级开关；关闭后增量更新回退为逐股请求 */
export const SOHU_BATCH_ENABLED = true;
/** 搜狐批量预取：最多自动重试 3 次（初始请求 + 3 次重试 = 最多 4 次请求） */
export const SOHU_BATCH_MAX_RETRIES = 3;

/**
 * 并发数归一化：非法值回落默认值，超过上限收敛到上限
 */
export function clampConcurrency(value?: number | null): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    return DEFAULT_CONCURRENCY;
  }
  return Math.min(Math.floor(value), MAX_CONCURRENCY);
}

/**
 * 请求速率归一化：非法值回落默认值，超过上限收敛到上限
 */
export function clampRequestsPerSecond(value?: number | null): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    return DEFAULT_RPS;
  }
  return Math.min(Math.floor(value), MAX_RPS);
}

/**
 * 把 RPS 换算为最小请求间隔（毫秒）
 * 默认 3 req/s 向下取整为 333ms。
 */
export function intervalMsForRps(value?: number | null): number {
  return Math.floor(1000 / clampRequestsPerSecond(value));
}

/** 限速器接口 */
export interface RateLimiter {
  /**
   * 等待到允许发起下一次请求的时刻
   * @remarks 所有 HTTP 请求（含重试）都必须先调用本方法
   */
  acquire(): Promise<void>;
  /** 最近 1 秒窗口内已放行的请求数（测试与状态展示用） */
  countInWindow(): number;
}

/**
 * 创建 1 秒滑动窗口限速器（不设 burst，并发的数量不能替代速率限制）
 * @param options.maxPerSecond 允许的最大请求数（自动 clamp）
 * @param options.now 时钟注入（默认 Date.now）
 * @param options.sleep 休眠注入（默认真实定时器）
 */
export function createSlidingWindowRateLimiter(options: {
  maxPerSecond?: number | null;
  windowMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
} = {}): RateLimiter {
  const maxPerSecond = clampRequestsPerSecond(options.maxPerSecond);
  const windowMs = options.windowMs && options.windowMs > 0 ? options.windowMs : RATE_WINDOW_MS;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const timestamps: number[] = [];

  const prune = (current: number): void => {
    while (timestamps.length > 0 && timestamps[0] <= current - windowMs) {
      timestamps.shift();
    }
  };

  return {
    async acquire(): Promise<void> {
      // 循环等待：可能被其它并发请求持续挤出窗口
      for (;;) {
        const current = now();
        prune(current);
        if (timestamps.length < maxPerSecond) {
          timestamps.push(current);
          return;
        }
        const wait = timestamps[0] + windowMs - current + 1;
        await sleep(wait > 0 ? wait : 1);
      }
    },
    countInWindow(): number {
      const current = now();
      prune(current);
      return timestamps.length;
    },
  };
}

/**
 * 创建匀速限流器：相邻请求至少间隔 intervalMs。
 *
 * 与滑动窗口不同，匀速限流器不允许短时突发；适合按最小请求间隔限速的数据源。
 */
export function createPacedRateLimiter(options: {
  intervalMs?: number | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
} = {}): RateLimiter {
  const intervalMs =
    typeof options.intervalMs === 'number' && Number.isFinite(options.intervalMs) && options.intervalMs > 0
      ? options.intervalMs
      : DEFAULT_REQUEST_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const timestamps: number[] = [];
  let nextAt = 0;
  let tail: Promise<void> = Promise.resolve();

  const prune = (current: number): void => {
    while (timestamps.length > 0 && timestamps[0] <= current - RATE_WINDOW_MS) {
      timestamps.shift();
    }
  };

  return {
    acquire(): Promise<void> {
      const task = tail.then(async () => {
        const current = now();
        if (current < nextAt) {
          await sleep(nextAt - current);
        }
        const issuedAt = now();
        nextAt = issuedAt + intervalMs;
        prune(issuedAt);
        timestamps.push(issuedAt);
      });
      tail = task.then(
        () => undefined,
        () => undefined
      );
      return task;
    },
    countInWindow(): number {
      const current = now();
      prune(current);
      return timestamps.length;
    },
  };
}

/** 行业等低频接口的默认随机间隔下限（毫秒） */
export const DEFAULT_JITTER_MIN_MS = 1000;
/** 行业等低频接口的默认随机间隔上限（毫秒） */
export const DEFAULT_JITTER_MAX_MS = 2000;

/**
 * 创建随机间隔限流器：相邻请求至少间隔 [min, max] 内的一个随机值。
 *
 * 与匀速限流器的区别：固定间隔本身就是明显的机器特征，随机化后更接近真人逐页浏览。
 * 用于东财 F10 这类「按页浏览」的接口，并发固定为 1 时等效于随机化串行。
 */
export function createJitteredRateLimiter(options: {
  minIntervalMs?: number | null;
  maxIntervalMs?: number | null;
  random?: () => number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
} = {}): RateLimiter {
  const minIntervalMs =
    typeof options.minIntervalMs === 'number' && Number.isFinite(options.minIntervalMs) && options.minIntervalMs > 0
      ? Math.floor(options.minIntervalMs)
      : DEFAULT_JITTER_MIN_MS;
  const maxIntervalMs =
    typeof options.maxIntervalMs === 'number' && Number.isFinite(options.maxIntervalMs)
      ? Math.max(minIntervalMs, Math.floor(options.maxIntervalMs))
      : DEFAULT_JITTER_MAX_MS;
  const random = options.random ?? Math.random;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const nextInterval = (): number =>
    minIntervalMs + Math.floor(random() * (maxIntervalMs - minIntervalMs + 1));

  const timestamps: number[] = [];
  let nextAt = 0;
  let tail: Promise<void> = Promise.resolve();

  const prune = (current: number): void => {
    while (timestamps.length > 0 && timestamps[0] <= current - RATE_WINDOW_MS) {
      timestamps.shift();
    }
  };

  return {
    acquire(): Promise<void> {
      const task = tail.then(async () => {
        const current = now();
        if (current < nextAt) {
          await sleep(nextAt - current);
        }
        const issuedAt = now();
        // 每次重新抽取，避免固定节奏
        nextAt = issuedAt + nextInterval();
        prune(issuedAt);
        timestamps.push(issuedAt);
      });
      tail = task.then(
        () => undefined,
        () => undefined
      );
      return task;
    },
    countInWindow(): number {
      const current = now();
      prune(current);
      return timestamps.length;
    },
  };
}

/**
 * 计算第 n 次自动重试前的退避延迟
 * @param retryCount 已完成的自动重试次数（从 1 开始）
 * @param random 抖动随机数注入（默认 Math.random）
 * @returns 延迟毫秒数（基础指数退避 + 0～500ms 抖动，且不超过上限）
 */
export function computeBackoffDelay(retryCount: number, random: () => number = Math.random): number {
  const attempt = Number.isFinite(retryCount) && retryCount >= 1 ? Math.floor(retryCount) : 1;
  const base = Math.min(BASE_RETRY_DELAY_MS * RETRY_BACKOFF_FACTOR ** (attempt - 1), MAX_RETRY_DELAY_MS);
  const jitter = Math.floor(random() * (RETRY_JITTER_MS + 1));
  return Math.min(base + jitter, MAX_RETRY_DELAY_MS);
}

/**
 * 解析 `Retry-After` 响应头
 * @param value 秒数字符串或 HTTP 日期
 * @param now 当前时间（毫秒），用于日期形式换算
 * @returns 毫秒延迟；无法解析时返回 null
 */
export function parseRetryAfter(value: unknown, now: number = Date.now()): number | null {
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
  if (Number.isNaN(parsed)) {
    return null;
  }
  return Math.max(0, parsed - now);
}

/**
 * 计算下一次重试时间戳
 * @param options.retryCount 本次失败后将累计的自动重试次数
 * @param options.now 当前时间（毫秒）
 * @param options.retryAfterMs 响应 `Retry-After` 解析值
 * @param options.random 抖动随机数注入
 * @returns epoch 毫秒
 */
export function computeNextRetryAt(options: {
  retryCount: number;
  now: number;
  retryAfterMs?: number | null;
  random?: () => number;
}): number {
  const delay = computeBackoffDelay(options.retryCount, options.random);
  const retryAfter = options.retryAfterMs && options.retryAfterMs > 0 ? options.retryAfterMs : 0;
  return options.now + Math.max(delay, retryAfter);
}

/** 数据任务类型 */
export type MarketDataKind =
  | 'active_codes'
  | 'delisted_codes'
  | 'calendar'
  | 'raw_daily'
  | 'qfq_daily'
  | 'hfq_daily';

/** 市场级任务使用的固定伪代码 */
export const MARKET_TASK_CODE = '__MARKET__';

/** 市场级任务类型（不绑定具体股票） */
export const MARKET_LEVEL_KINDS: readonly MarketDataKind[] = ['active_codes', 'delisted_codes', 'calendar'];

/**
 * 股票级日线任务类型
 *
 * 一只证券只生成一个日线任务：一次请求取回原始日线后，qfq/hfq 因子由同一批数据在本地推导。
 * `qfq_daily / hfq_daily` 仅保留在类型与标签中，用于兼容历史 `sync_state` 行与前端展示，不再生成。
 */
export const DAILY_KINDS: readonly MarketDataKind[] = ['raw_daily'];

/** 数据任务类型的中文标签 */
export const DATA_KIND_LABELS: Record<MarketDataKind, string> = {
  active_codes: '在市证券名录',
  delisted_codes: '退市证券清单',
  calendar: '交易日历',
  raw_daily: '原始日线',
  qfq_daily: '前复权日线',
  hfq_daily: '后复权日线',
};

/**
 * 生成任务键
 * @param stockCode 股票代码；市场级任务传 null
 * @param kind 数据类型
 * @returns `<stock_code>:<data_kind>` 或 `__MARKET__:<data_kind>`
 */
export function buildTaskKey(stockCode: string | null | undefined, kind: MarketDataKind): string {
  const code = stockCode && stockCode.trim() !== '' ? stockCode.trim() : MARKET_TASK_CODE;
  return `${code}:${kind}`;
}

/** `YYYYMMDD` → `YYYY-MM-DD` */
export function ymdToIso(value: string): string {
  if (!/^\d{8}$/.test(value)) {
    return value;
  }
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
}

/** `YYYY-MM-DD` → `YYYYMMDD` */
export function isoToYmd(value: string): string {
  return value.replace(/-/g, '');
}

/**
 * 取日历中严格晚于给定日期的首个交易日
 * @param calendar 升序排列的交易日（YYYY-MM-DD）
 * @param date 基准日期（YYYY-MM-DD）
 * @returns 下一交易日；不存在时返回 null
 */
export function nextTradingDay(calendar: readonly string[], date: string): string | null {
  for (const candidate of calendar) {
    if (candidate > date) {
      return candidate;
    }
  }
  return null;
}

/**
 * 取日历中严格早于给定日期的最近交易日
 *
 * 增量下载用它把请求起点前移一个交易日，让区间首日是否除权除息可被识别。
 * @param calendar 升序排列的交易日（YYYY-MM-DD）
 * @param date 基准日期（YYYY-MM-DD）
 * @returns 上一交易日；不存在时返回 null
 */
export function previousTradingDay(calendar: readonly string[], date: string): string | null {
  let previous: string | null = null;
  for (const candidate of calendar) {
    if (candidate >= date) {
      break;
    }
    previous = candidate;
  }
  return previous;
}

/** 搜狐批量预取的单个任务输入 */
export interface SohuBatchTaskInput {
  stockCode: string;
  /** 该证券的写入起点，即 last_success_date 的下一个交易日 */
  firstMissingDate: string;
  /**
   * 请求锚点，即 last_success_date（最后有行情的交易日）。
   * 必须早于 firstMissingDate；缺失或非法时回退到 firstMissingDate 的上一交易日。
   */
  anchorDate: string;
}

/** 一批搜狐日线请求计划；日期均为 YYYY-MM-DD */
export interface SohuBatchPlan {
  requestStartDate: string;
  endDate: string;
  stockCodes: string[];
}

/**
 * 按请求起点分桶生成搜狐批量计划。
 *
 * 请求起点为 `firstMissingDate` 的上一交易日（与逐股增量一致），
 * 用于识别区间首日是否除权除息。同一请求起点下按批量上限拆批。
 */
export function buildSohuBatchPlans(
  tasks: readonly SohuBatchTaskInput[],
  calendar: readonly string[],
  endDate: string,
  batchSize: number = SOHU_BATCH_SIZE
): SohuBatchPlan[] {
  const size = Number.isFinite(batchSize) && batchSize > 0 ? Math.floor(batchSize) : SOHU_BATCH_SIZE;
  const buckets = new Map<string, string[]>();

  for (const task of tasks) {
    if (!task.stockCode || !task.firstMissingDate || task.firstMissingDate > endDate) {
      continue;
    }
    // 锚点必须是“最后有行情的交易日”，不能用 firstMissingDate 前移推导：
    // 停牌会导致前移日没有 bar，除权除息将无法识别。
    const requestStartDate =
      task.anchorDate && task.anchorDate < task.firstMissingDate
        ? task.anchorDate
        : previousTradingDay(calendar, task.firstMissingDate) ?? task.firstMissingDate;
    const bucket = buckets.get(requestStartDate) ?? [];
    bucket.push(task.stockCode);
    buckets.set(requestStartDate, bucket);
  }

  const plans: SohuBatchPlan[] = [];
  const sortedBuckets = Array.from(buckets.entries()).sort((left, right) =>
    left[0].localeCompare(right[0])
  );
  for (const [requestStartDate, codes] of sortedBuckets) {
    const sortedCodes = Array.from(new Set(codes)).sort();
    for (let index = 0; index < sortedCodes.length; index += size) {
      plans.push({
        requestStartDate,
        endDate,
        stockCodes: sortedCodes.slice(index, index + size),
      });
    }
  }
  return plans;
}

/**
 * 取日历中不晚于今天的最新交易日
 * @param calendar 升序排列的交易日（YYYY-MM-DD）
 * @param today 今天（YYYY-MM-DD）
 * @returns 最新交易日；不存在时返回 null
 */
export function latestTradingDay(calendar: readonly string[], today: string): string | null {
  let latest: string | null = null;
  for (const candidate of calendar) {
    if (candidate <= today) {
      latest = candidate;
    } else {
      break;
    }
  }
  return latest;
}

/** 本地时区今天（YYYY-MM-DD） */
export function localTodayIso(now: number = Date.now()): string {
  const date = new Date(now);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 工作池执行结果 */
export interface WorkerPoolOptions<T> {
  concurrency: number;
  /** 领取下一个任务；返回 null 表示当前无可领取任务 */
  claim: () => T | null | Promise<T | null>;
  /** 执行任务（失败由 execute 内部处理，不得抛出中断池） */
  run: (task: T) => Promise<void>;
  /** 是否继续领取（默认一直领取到 claim 返回 null） */
  shouldContinue?: () => boolean;
  /**
   * 每完成一个任务后让出事件循环。
   * 默认使用 setImmediate，保证 IPC 与窗口消息在连续任务之间仍能被处理。
   */
  yieldToEventLoop?: () => Promise<void>;
}

/** 默认让出点：setImmediate 在 check 阶段执行，能让 I/O 回调先得到处理 */
function defaultYieldToEventLoop(): Promise<void> {
  return new Promise<void>(resolve => setImmediate(resolve));
}

/**
 * 动态领取型工作池：并发数即实际同时在跑的任务数上限
 * @returns 池内全部 worker 结束后的 Promise
 */
export async function runWorkerPool<T>(options: WorkerPoolOptions<T>): Promise<void> {
  const concurrency = Math.max(1, Math.floor(options.concurrency));
  const shouldContinue = options.shouldContinue ?? (() => true);
  const yieldToEventLoop = options.yieldToEventLoop ?? defaultYieldToEventLoop;

  const worker = async (): Promise<void> => {
    while (shouldContinue()) {
      const task = await options.claim();
      if (task === null) {
        return;
      }
      try {
        await options.run(task);
      } catch {
        // 单任务异常不得中断整个池；具体错误由 run 内部记录到任务状态
      }
      await yieldToEventLoop();
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
}
