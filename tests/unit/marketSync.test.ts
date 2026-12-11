import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: () => '',
  },
}));

vi.mock('electron-log', () => ({
  default: {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  },
}));

import {
  executeMarket,
  getMarketMeta,
  openMarketDatabase,
  queryMarketRows,
  queryMarketValue,
  setMarketMeta,
  type MarketDatabase,
} from '../../electron/marketDatabase';
import {
  createDefaultFetchText,
  createMarketSyncService,
  describeSyncError,
  detectCorporateAction,
  extractRetryAfterMs,
  isHfqFactorJump,
  toDailyBars,
  type MarketSyncService,
} from '../../electron/services/marketDataSyncService';
import {
  buildSohuBatchPlans,
  buildTaskKey,
  clampConcurrency,
  clampRequestsPerSecond,
  computeBackoffDelay,
  computeNextRetryAt,
  createPacedRateLimiter,
  createSlidingWindowRateLimiter,
  intervalMsForRps,
  parseRetryAfter,
  runWorkerPool,
} from '../../electron/services/marketSyncPolicy';
import {
  countTasks,
  getSecurity,
  getTask,
  insertPendingTasks,
  listTradingCalendar,
  markTaskRetry,
  markTaskSuccess,
  readAdjustFactors,
  readDailyRaw,
  replaceAdjustFactors,
  replaceTradingCalendar,
  resetFailedTasks,
  saveSecurities,
  setTasksPending,
  summarizeIncrementalTasks,
  upsertDailyRaw,
  upsertSuspensionEvents,
  type MarketSecurityInput,
  type SuspensionEventRow,
} from '../../electron/services/marketRepository';
import type { MarketKlineItem, MarketSdkLike } from '../../electron/services/marketSdkClient';
import type { MarketSuspensionService } from '../../electron/services/marketSuspensionService';
import type { MarketHttpFetch } from '../../electron/services/marketUniverseService';
import {
  getTradingCalendarCached,
  invalidateTradingCalendarCache,
} from '../../electron/services/tradingCalendarCache';
import * as marketRepositoryModule from '../../electron/services/marketRepository';

/** 固定日历 */
const CALENDAR = ['2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-23', '2026-11-24'];
/** 假时钟：2026-11-25 10:00（本地时间） */
const BASE_TIME = new Date(2026, 10, 25, 10, 0, 0).getTime();

let db: MarketDatabase;
let clock = BASE_TIME;
let service: MarketSyncService | null = null;

const now = (): number => clock;
const sleep = async (ms: number): Promise<void> => {
  clock += ms;
  await Promise.resolve();
};

beforeEach(() => {
  db = openMarketDatabase(':memory:', true);
  clock = BASE_TIME;
  invalidateTradingCalendarCache();
});

afterEach(() => {
  service?.stop();
  service = null;
  db.close();
});

const EMPTY_SSE = JSON.stringify({ result: [], pageHelp: { total: 0, pageCount: 0 } });
const EMPTY_SZSE = JSON.stringify([{ metadata: { pagecount: 0 }, tabkey: 'tab1', data: [] }]);
const EMPTY_BSE = JSON.stringify({ data: { content: [], page: { totalPages: 0 } } });

const fetchText: MarketHttpFetch = async request => {
  if (request.url.includes('query.sse.com.cn')) {
    return EMPTY_SSE;
  }
  if (request.url.includes('szse.cn')) {
    return EMPTY_SZSE;
  }
  if (request.url.includes('bse.cn')) {
    return EMPTY_BSE;
  }
  return JSON.stringify({ jbzl: [] });
};

interface KlineRequest {
  symbol: string;
  adjust: '' | 'qfq' | 'hfq';
  startDate?: string;
  endDate?: string;
}

interface FakeSdk {
  sdk: MarketSdkLike;
  requests: KlineRequest[];
  releaseAll: () => void;
}

/** yyyymmdd → yyyy-mm-dd */
function toIso(value: string | undefined, fallback: string): string {
  if (!value || value.length !== 8) {
    return fallback;
  }
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
}

/**
 * 构造一组原始日线
 *
 * 涨跌额/涨跌幅按「当日收盘 - 前一日收盘」给出，保证无除权除息事件（因子恒为 1）；
 * 否则聚合推导会把每个交易日都误判为事件。
 */
function klinesFor(symbol: string, startDate?: string, endDate?: string): MarketKlineItem[] {
  void symbol;
  const start = toIso(startDate, '1990-01-01');
  const end = toIso(endDate, '2999-12-31');
  const dates = CALENDAR.filter(date => date >= start && date <= end);
  const priceAt = (date: string): number => Number((10 + CALENDAR.indexOf(date)).toFixed(2));

  return dates.map((date, index) => {
    const price = priceAt(date);
    const previous = index > 0 ? priceAt(dates[index - 1]) : price;
    const change = Number((price - previous).toFixed(2));
    return {
      date,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: 100,
      amount: 1000,
      amplitude: 2,
      changePercent: previous > 0 ? Number(((change / previous) * 100).toFixed(2)) : 0,
      change,
      turnoverRate: 1,
    };
  });
}

function makeSdk(options: {
  codes?: string[];
  failAllKlines?: boolean;
  blockKlines?: boolean;
  names?: Record<string, string>;
} = {}): FakeSdk {
  const requests: KlineRequest[] = [];
  const releases: Array<() => void> = [];

  const sdk: MarketSdkLike = {
    async getHistoryKline(symbol, request) {
      requests.push({ symbol, adjust: request.adjust, startDate: request.startDate, endDate: request.endDate });
      if (options.failAllKlines) {
        throw new Error('模拟网络错误');
      }
      if (options.blockKlines) {
        await new Promise<void>(resolve => {
          releases.push(resolve);
        });
      }
      return klinesFor(symbol, request.startDate, request.endDate);
    },
    async getAShareCodeList() {
      return options.codes ?? ['600519', '000001'];
    },
    async getTradingCalendar() {
      return CALENDAR;
    },
    async getAllQuotesByCodes(codes) {
      return codes.map(code => ({ code, name: options.names?.[code] ?? code }));
    },
    async search() {
      return [];
    },
  };

  return {
    sdk,
    requests,
    releaseAll: () => {
      while (releases.length > 0) {
        releases.pop()?.();
      }
    },
  };
}

interface BatchRequest {
  symbols: string[];
  startDate?: string;
  endDate?: string;
  /** 请求发出时的假时钟，用于验证限速节奏 */
  at: number;
}

interface FakeBatchSdk extends FakeSdk {
  batchRequests: BatchRequest[];
}

function makeBatchSdk(
  options: {
    failBatch?: boolean;
    /** 前 N 次批量请求失败，之后成功；用于验证有限重试 */
    failBatchTimes?: number;
    /** 自定义批量失败错误（如 HTTP 404 / 解析异常） */
    batchError?: Error;
    emptyBatch?: boolean;
    omitSymbols?: string[];
    failAllKlines?: boolean;
  } = {}
): FakeBatchSdk {
  const fake = makeSdk({ failAllKlines: options.failAllKlines });
  const batchRequests: BatchRequest[] = [];
  const sdk: MarketSdkLike = {
    ...fake.sdk,
    getHistoryKlines: async (symbols, request) => {
      batchRequests.push({
        symbols: [...symbols],
        startDate: request.startDate,
        endDate: request.endDate,
        at: clock,
      });
      const failTimes = options.failBatchTimes ?? 0;
      if (options.failBatch || batchRequests.length <= failTimes) {
        throw options.batchError ?? new Error('模拟批量请求失败');
      }
      const result = new Map<string, MarketKlineItem[]>();
      if (options.emptyBatch) {
        return result;
      }
      for (const symbol of symbols) {
        if (options.omitSymbols?.includes(symbol)) continue;
        result.set(symbol, klinesFor(symbol, request.startDate, request.endDate));
      }
      return result;
    },
  };
  return { sdk, requests: fake.requests, releaseAll: fake.releaseAll, batchRequests };
}

function suspensionOf(
  events: SuspensionEventRow[],
  dataState: 'ok' | 'stale' | 'unavailable'
): MarketSuspensionService {
  return {
    refresh: vi.fn(async () => ({ success: true })),
    getStatus: () => ({
      latestTradeDate: '2026-11-24',
      suspendedCount: dataState === 'ok' ? events.length : 0,
      newlySuspendedCount: 0,
      resumedCount: 0,
      suspended: [],
      resumed: [],
      dataState,
      updatedAt: dataState === 'ok' ? '2026-11-25T10:00:00.000Z' : null,
    }),
    getSnapshot: () => ({
      events,
      dataState,
      updatedAt: dataState === 'ok' ? '2026-11-25T10:00:00.000Z' : null,
    }),
    isRefreshing: () => false,
  };
}

/**
 * 自定义原始日线序列的 SDK：用于构造区间内发生除权除息的场景
 * @param rawCloses 日期 → 不复权收盘价
 * @param impliedPrev 日期 → 除权后的「前一日收盘」（省略则等于前一交易日收盘，即无事件）
 */
function makeRawSdk(options: {
  rawCloses: Record<string, number>;
  impliedPrev?: Record<string, number>;
}): FakeSdk {
  const requests: KlineRequest[] = [];
  const dates = Object.keys(options.rawCloses).sort();
  const items: MarketKlineItem[] = dates.map((date, index) => {
    const close = options.rawCloses[date];
    const previous = index > 0 ? options.rawCloses[dates[index - 1]] : close;
    const impliedPrevious = options.impliedPrev?.[date] ?? previous;
    const change = Number((close - impliedPrevious).toFixed(4));
    return {
      date,
      open: close,
      high: close,
      low: close,
      close,
      volume: 100,
      amount: 1000,
      amplitude: 2,
      changePercent: Number(((change / impliedPrevious) * 100).toFixed(4)),
      change,
      turnoverRate: 1,
    };
  });

  const sdk: MarketSdkLike = {
    async getHistoryKline(symbol, request) {
      requests.push({
        symbol,
        adjust: request.adjust,
        startDate: request.startDate,
        endDate: request.endDate,
      });
      const start = toIso(request.startDate, '1990-01-01');
      const end = toIso(request.endDate, '2999-12-31');
      return items.filter(item => item.date >= start && item.date <= end);
    },
    async getAShareCodeList() {
      return ['600519'];
    },
    async getTradingCalendar() {
      return CALENDAR;
    },
    async getAllQuotesByCodes(codes) {
      return codes.map(code => ({ code, name: '贵州茅台' }));
    },
    async search() {
      return [];
    },
  };
  return { sdk, requests, releaseAll: () => undefined };
}

/** 等待条件成立（真实时间轮询，避免与服务内部假时钟耦合） */
async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const startedAt = Date.now();
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('waitFor 超时');
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

/** 构造已具备在市证券与日线任务的最小库 */
function seedIncrementalDb(lastSuccess: Record<string, string> = {}): void {
  const securities: MarketSecurityInput[] = [
    {
      code: '600519',
      exchange: 'SH',
      name: '贵州茅台',
      listDate: '2001-08-27',
      delistDate: null,
      isActive: true,
      codeSource: 'manual',
      fetchedAt: 1,
    },
    {
      code: '000001',
      exchange: 'SZ',
      name: '平安银行',
      listDate: '1991-04-03',
      delistDate: null,
      isActive: true,
      codeSource: 'manual',
      fetchedAt: 1,
    },
  ];
  saveSecurities(db, securities, 1);
  replaceTradingCalendar(db, CALENDAR, 'test');

  // 一证券一个日线任务
  insertPendingTasks(
    db,
    securities.map(security => ({ stockCode: security.code, dataKind: 'raw_daily' as const })),
    1
  );

  for (const [code, date] of Object.entries(lastSuccess)) {
    markTaskSuccess(db, buildTaskKey(code, 'raw_daily'), date, 1);
  }
}

/** 已回填到 2026-11-19、区间为 11-20 起的因子增量场景 */
const SEED_RAW_CLOSES: Record<string, number> = {
  '2026-11-17': 10,
  '2026-11-18': 10.02,
  '2026-11-19': 10.05,
};
/** 无除权除息的增量数据 */
const NEW_RAW_CLOSES: Record<string, number> = {
  '2026-11-20': 10.1,
  '2026-11-23': 10.15,
  '2026-11-24': 10.2,
};
/** 11-23 发生 10 送 10（价格减半），除权后前收为 10.1 / 2 */
const NEW_RAW_CLOSES_WITH_SPLIT: Record<string, number> = {
  '2026-11-20': 10.1,
  '2026-11-23': 5.5,
  '2026-11-24': 5.6,
};

function seedFactorIncrementalDb(): void {
  saveSecurities(
    db,
    [
      {
        code: '600519',
        exchange: 'SH',
        name: '贵州茅台',
        listDate: '2001-08-27',
        delistDate: null,
        isActive: true,
        codeSource: 'manual',
        fetchedAt: 1,
      },
    ],
    1
  );
  replaceTradingCalendar(db, CALENDAR, 'test');
  const seedDates = Object.keys(SEED_RAW_CLOSES).sort();
  upsertDailyRaw(
    db,
    '600519',
    seedDates.map((tradeDate, index) => {
      const close = SEED_RAW_CLOSES[tradeDate];
      const previous = index > 0 ? SEED_RAW_CLOSES[seedDates[index - 1]] : close;
      return {
        tradeDate,
        open: close,
        high: close,
        low: close,
        close,
        volume: 100,
        amount: 1000,
        turnoverRate: 1,
        changeAmount: Number((close - previous).toFixed(4)),
        changePercent: previous > 0 ? Number((((close - previous) / previous) * 100).toFixed(4)) : 0,
      };
    }),
    'test'
  );
  // 历史无除权事件，因子恒为 1（与本地推导口径一致）
  replaceAdjustFactors(
    db,
    '600519',
    seedDates.map(tradeDate => ({ tradeDate, qfqFactor: 1, hfqFactor: 1 }))
  );

  insertPendingTasks(db, [{ stockCode: '600519', dataKind: 'raw_daily' }], 1);
  markTaskSuccess(db, buildTaskKey('600519', 'raw_daily'), '2026-11-19', 1);
}

describe('失败原因展开', () => {
  it('展开 fetch failed 的 cause 链与错误码', () => {
    const cause = Object.assign(new Error('read ECONNRESET'), {
      code: 'ECONNRESET',
      syscall: 'read',
    });
    const failure = new Error('fetch failed') as Error & { cause?: unknown };
    failure.cause = cause;

    const text = describeSyncError(failure);
    expect(text).toContain('fetch failed');
    expect(text).toContain('ECONNRESET');
    expect(text).toContain('cause:');
  });

  it('HTTP 错误保留状态码，非 Error 值也能展示', () => {
    const httpError = Object.assign(new Error('Bad Gateway'), { status: 502 });
    expect(describeSyncError(httpError)).toContain('HTTP 502');
    expect(describeSyncError('字符串错误')).toBe('字符串错误');
  });

  it('网络异常时 HTTP 适配器补上 URL 与底层原因', async () => {
    const originalFetch = globalThis.fetch;
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    const failure = new Error('fetch failed') as Error & { cause?: unknown };
    failure.cause = cause;
    globalThis.fetch = (async () => {
      throw failure;
    }) as unknown as typeof fetch;

    try {
      const fetchText = createDefaultFetchText(1000);
      let caught: unknown = null;
      try {
        await fetchText({ url: 'https://example.test/kline' });
      } catch (error) {
        caught = error;
      }
      const text = describeSyncError(caught);
      expect(text).toContain('https://example.test/kline');
      expect(text).toContain('ENOTFOUND');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('HTTP 适配器跟随重定向时携带 Set-Cookie（北交所反爬）', async () => {
    const originalFetch = globalThis.fetch;
    const cookies: string[] = [];
    let call = 0;
    globalThis.fetch = (async (_url, init) => {
      const headers = new Headers(init?.headers as HeadersInit);
      cookies.push(headers.get('cookie') ?? '');
      call += 1;
      if (call === 1) {
        return new Response('', {
          status: 302,
          headers: {
            Location: 'https://www.bse.cn/nqxxController/nqxxCnzq.do',
            'Set-Cookie': 'C3VK=abc; Path=/',
          },
        });
      }
      return new Response('{"ok":true}', { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const fetchText = createDefaultFetchText(1000);
      const text = await fetchText({
        url: 'https://www.bse.cn/nqxxController/nqxxCnzq.do',
        method: 'POST',
      });
      expect(text).toBe('{"ok":true}');
      expect(cookies).toHaveLength(2);
      expect(cookies[0]).toBe('');
      expect(cookies[1]).toContain('C3VK=abc');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('除权除息判定', () => {
  it('无事件时相邻点不判定为跳变（含两位小数舍入噪声）', () => {
    expect(
      isHfqFactorJump(
        { tradeDate: '2026-11-17', rawClose: 10, hfqFactor: 2 },
        { tradeDate: '2026-11-18', rawClose: 10.02, hfqFactor: 20.04 / 10.02 }
      )
    ).toBe(false);

    // 低价股：两位小数舍入噪声可达 1.5%，阈值应随价格放大
    expect(
      isHfqFactorJump(
        { tradeDate: '2026-11-17', rawClose: 2, hfqFactor: 0.5 },
        { tradeDate: '2026-11-18', rawClose: 2.01, hfqFactor: 0.99 / 2.01 }
      )
    ).toBe(false);
  });

  it('分红送转使后复权因子跳变时判定为事件', () => {
    expect(
      isHfqFactorJump(
        { tradeDate: '2026-11-20', rawClose: 10.1, hfqFactor: 2 },
        { tradeDate: '2026-11-23', rawClose: 11, hfqFactor: 2.1 }
      )
    ).toBe(true);
  });

  it('区间中段的跳变也能被扫描出来', () => {
    expect(
      detectCorporateAction([
        { tradeDate: '2026-11-19', rawClose: 10.05, hfqFactor: 2 },
        { tradeDate: '2026-11-20', rawClose: 10.1, hfqFactor: 2 },
        { tradeDate: '2026-11-23', rawClose: 11, hfqFactor: 2.1 },
      ])
    ).toBe(true);
    expect(
      detectCorporateAction([
        { tradeDate: '2026-11-19', rawClose: 10.05, hfqFactor: 2 },
        { tradeDate: '2026-11-20', rawClose: 10.1, hfqFactor: 2 },
      ])
    ).toBe(false);
  });
});

describe('同步策略原语', () => {
  it('并发默认 10、最大 15，超出上限收敛到 15', () => {
    expect(clampConcurrency(undefined)).toBe(10);
    expect(clampConcurrency(0)).toBe(10);
    expect(clampConcurrency(4)).toBe(4);
    expect(clampConcurrency(10)).toBe(10);
    expect(clampConcurrency(100)).toBe(15);
  });

  it('RPS 默认 3、最大 20，超出上限收敛到 20', () => {
    expect(clampRequestsPerSecond(undefined)).toBe(3);
    expect(clampRequestsPerSecond(10)).toBe(10);
    expect(clampRequestsPerSecond(100)).toBe(20);
  });

  it('RPS 换算为最小间隔：默认 3 req/s 对应 333ms', () => {
    expect(intervalMsForRps(undefined)).toBe(333);
    expect(intervalMsForRps(4)).toBe(250);
    expect(intervalMsForRps(100)).toBe(50);
  });

  it('工作池实际并发不超过配置上限', async () => {
    for (const limit of [5, 10, 15]) {
      let inFlight = 0;
      let maxInFlight = 0;
      let issued = 0;
      const total = 12;

      await runWorkerPool<number>({
        concurrency: limit,
        claim: () => (issued < total ? issued++ : null),
        run: async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise(resolve => setTimeout(resolve, 1));
          inFlight -= 1;
        },
      });

      expect(maxInFlight).toBeLessThanOrEqual(limit);
      expect(issued).toBe(total);
    }
  });

  it('工作池每完成一个任务后让出事件循环', async () => {
    let issued = 0;
    let yielded = 0;
    const total = 7;

    await runWorkerPool<number>({
      concurrency: 3,
      claim: () => (issued < total ? issued++ : null),
      run: async () => undefined,
      yieldToEventLoop: async () => {
        yielded += 1;
      },
    });

    expect(yielded).toBe(total);
  });

  it('1 秒滑动窗口：快速响应场景下任意 1 秒窗口不超过 3 次请求', async () => {
    let fakeClock = 0;
    const limiter = createSlidingWindowRateLimiter({
      maxPerSecond: 3,
      now: () => fakeClock,
      sleep: async ms => {
        fakeClock += ms;
      },
    });

    const issuedAt: number[] = [];
    for (let index = 0; index < 10; index += 1) {
      await limiter.acquire();
      issuedAt.push(fakeClock);
    }

    for (let index = 0; index < issuedAt.length; index += 1) {
      const windowEnd = issuedAt[index];
      const inWindow = issuedAt.filter(time => time > windowEnd - 1000 && time <= windowEnd);
      expect(inWindow.length).toBeLessThanOrEqual(3);
    }
    expect(issuedAt[3] - issuedAt[0]).toBeGreaterThanOrEqual(1000);
  });

  it('匀速限流器：相邻请求至少间隔 333ms', async () => {
    let fakeClock = 0;
    const limiter = createPacedRateLimiter({
      intervalMs: 333,
      now: () => fakeClock,
      sleep: async ms => {
        fakeClock += ms;
      },
    });

    const issuedAt: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      await limiter.acquire();
      issuedAt.push(fakeClock);
    }

    expect(issuedAt).toEqual([0, 333, 666, 999]);
  });

  it('匀速限流器：并发 acquire 仍按 333ms 间隔放行', async () => {
    let fakeClock = 0;
    interface Waiter {
      at: number;
      resolve: () => void;
    }
    let waiters: Waiter[] = [];
    const limiter = createPacedRateLimiter({
      intervalMs: 333,
      now: () => fakeClock,
      sleep: ms =>
        new Promise<void>(resolve => {
          waiters.push({ at: fakeClock + ms, resolve });
        }),
    });

    const issuedAt: number[] = [];
    const tasks = Array.from({ length: 4 }, async () => {
      await limiter.acquire();
      issuedAt.push(fakeClock);
    });

    for (let guard = 0; guard < 20 && issuedAt.length < 4; guard += 1) {
      if (waiters.length === 0) {
        await new Promise(resolve => setTimeout(resolve, 0));
        continue;
      }
      const due = Math.min(...waiters.map(waiter => waiter.at));
      fakeClock = Math.max(fakeClock, due);
      const batch = waiters.filter(waiter => waiter.at === due);
      waiters = waiters.filter(waiter => waiter.at !== due);
      batch.forEach(waiter => waiter.resolve());
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    await Promise.all(tasks);

    expect(issuedAt).toEqual([0, 333, 666, 999]);
  });

  it('指数退避 1s / 2s / 4s，上限 60s，附加 0～500ms 抖动', () => {
    expect(computeBackoffDelay(1, () => 0)).toBe(1000);
    expect(computeBackoffDelay(2, () => 0)).toBe(2000);
    expect(computeBackoffDelay(3, () => 0)).toBe(4000);
    expect(computeBackoffDelay(6, () => 0)).toBe(32000);
    expect(computeBackoffDelay(10, () => 0)).toBe(60000);
    // 抖动为 0～500ms：random()=0.999 时取满 500ms
    expect(computeBackoffDelay(1, () => 0.999)).toBe(1500);
  });

  it('Retry-After 与计算延迟取较大值', () => {
    expect(parseRetryAfter('3')).toBe(3000);
    expect(parseRetryAfter('not-a-date')).toBeNull();

    const nextRetryAt = computeNextRetryAt({
      retryCount: 1,
      now: 1000,
      retryAfterMs: 8000,
      random: () => 0,
    });
    expect(nextRetryAt).toBe(9000);
  });

  it('从异常中读取 Retry-After', () => {
    expect(extractRetryAfterMs({ retryAfterMs: 1500 })).toBe(1500);
    expect(extractRetryAfterMs({ headers: { 'retry-after': '2' } })).toBe(2000);
    expect(extractRetryAfterMs(new Error('普通错误'))).toBeNull();
  });

  it('批量计划按请求起点分桶并在超过 50 只时拆批', () => {
    const tasks = Array.from({ length: 51 }, (_, index) => ({
      stockCode: String(index + 1).padStart(6, '0'),
      firstMissingDate: '2026-11-18',
      anchorDate: '2026-11-17',
    }));

    const plans = buildSohuBatchPlans(tasks, CALENDAR, '2026-11-24', 50);
    expect(plans).toHaveLength(2);
    expect(plans[0].requestStartDate).toBe('2026-11-17');
    expect(plans[0].endDate).toBe('2026-11-24');
    expect(plans[0].stockCodes).toHaveLength(50);
    expect(plans[1].stockCodes).toHaveLength(1);
  });

  it('批量计划对不同缺失日按各自请求起点分开', () => {
    const plans = buildSohuBatchPlans(
      [
        { stockCode: '600519', firstMissingDate: '2026-11-18', anchorDate: '2026-11-17' },
        { stockCode: '000001', firstMissingDate: '2026-11-21', anchorDate: '2026-11-20' },
      ],
      CALENDAR,
      '2026-11-24'
    );
    expect(plans.map(plan => plan.requestStartDate)).toEqual(['2026-11-17', '2026-11-20']);
  });

  it('批量计划优先使用显式锚点，非法锚点回退前移一日', () => {
    const plans = buildSohuBatchPlans(
      [
        // 锚点不是紧邻前一交易日：显式锚点优先，避免靠前移推导
        { stockCode: '000698', firstMissingDate: '2026-11-20', anchorDate: '2026-11-17' },
        // 锚点晚于起点：非法，回退到前一交易日
        { stockCode: '600519', firstMissingDate: '2026-11-20', anchorDate: '2026-11-23' },
        // 锚点缺失：回退到前一交易日，与 600519 同桶
        { stockCode: '000001', firstMissingDate: '2026-11-20', anchorDate: '' },
      ],
      CALENDAR,
      '2026-11-24'
    );

    expect(plans).toHaveLength(2);
    expect(plans.map(plan => plan.requestStartDate)).toEqual(['2026-11-17', '2026-11-19']);
    expect(plans[1].stockCodes).toEqual(['000001', '600519']);
  });

  it('复牌日等于最新交易日时最早缺失日期取复牌日', () => {
    seedIncrementalDb({ '600519': '2026-12-01' });
    upsertSuspensionEvents(
      db,
      [
        {
          code: '600519',
          suspendDate: '2026-12-02',
          expectedResumeDate: '2026-12-03',
          actualResumeDate: '2026-12-03',
          reason: '测试停牌',
          sourceUpdatedAt: null,
        },
      ],
      'test',
      1
    );

    const summary = summarizeIncrementalTasks(db, '2026-12-03', {
      calendar: ['2026-12-01', '2026-12-02', '2026-12-03'],
      suspensionDataState: 'ok',
    });
    const key = buildTaskKey('600519', 'raw_daily');
    expect(summary.behindCount).toBe(1);
    expect(summary.gapStartByTaskKey[key]).toBe('2026-12-02');
    expect(summary.earliestGapStart).toBe('2026-12-03');
    expect(summary.anchorByTaskKey[key]).toBe('2026-12-01');
  });

  it('停牌覆盖任务不进入批量起点映射，数据不可用时恢复为真实缺口', () => {
    seedIncrementalDb({ '600519': '2026-11-09' });
    upsertSuspensionEvents(
      db,
      [
        {
          code: '600519',
          suspendDate: '2026-11-10',
          expectedResumeDate: null,
          actualResumeDate: null,
          reason: '测试停牌',
          sourceUpdatedAt: null,
        },
      ],
      'test',
      1
    );

    const covered = summarizeIncrementalTasks(db, '2026-11-24', {
      calendar: CALENDAR,
      suspensionDataState: 'ok',
    });
    const key = buildTaskKey('600519', 'raw_daily');
    expect(covered.realGapTaskKeys).not.toContain(key);
    expect(covered.gapStartByTaskKey[key]).toBeUndefined();

    const conservative = summarizeIncrementalTasks(db, '2026-11-24', {
      calendar: CALENDAR,
      suspensionDataState: 'unavailable',
    });
    expect(conservative.realGapTaskKeys).toContain(key);
    expect(conservative.gapStartByTaskKey[key]).toBe('2026-11-17');
  });
});

describe('全量回填', () => {
  it('首次启动先同步证券池，再幂等生成任务并完成回填', async () => {
    replaceTradingCalendar(db, CALENDAR, 'test');
    const fake = makeSdk({ names: { '600519': '贵州茅台', '000001': '平安银行' } });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const result = await service.start();
    expect(result.success).toBe(true);
    expect(getMarketMeta('sync_mode', db)).toBe('full');

    await waitFor(() => !service?.isRunning());

    const status = service.getStatus();
    expect(status.state).toBe('completed');
    // 2 个市场级任务 + 2 只证券 × 1 个日线任务
    expect(status.total).toBe(4);
    expect(status.success).toBe(4);
    expect(status.failed).toBe(0);

    // 原始日线：2 只证券 × 6 个交易日
    expect(readDailyRaw(db, '600519')).toHaveLength(CALENDAR.length);
    expect(readDailyRaw(db, '000001')).toHaveLength(CALENDAR.length);

    // 无除权事件：因子恒为 1，且与原始日线逐日一一对应
    const factor = queryMarketRows(
      "SELECT qfq_factor, hfq_factor FROM adjust_factors WHERE stock_code = '600519' AND trade_date = '2026-11-17'",
      [],
      db
    );
    expect(Number(factor[0][0])).toBeCloseTo(1);
    expect(Number(factor[0][1])).toBeCloseTo(1);
    expect(
      Number(
        queryMarketValue<number>("SELECT COUNT(*) FROM adjust_factors WHERE stock_code = '600519'", [], db)
      )
    ).toBe(CALENDAR.length);

    // 周/月派生缓存
    expect(
      Number(
        queryMarketValue<number>(
          "SELECT COUNT(*) FROM kline_weekly_raw WHERE stock_code = '600519'",
          [],
          db
        )
      )
    ).toBe(2);
    expect(
      Number(
        queryMarketValue<number>(
          "SELECT COUNT(*) FROM kline_monthly_raw WHERE stock_code = '600519'",
          [],
          db
        )
      )
    ).toBe(1);

    // 每只证券只发起一次原始日线请求（不再按复权类型重复下载）
    expect(fake.requests).toHaveLength(2);
    for (const request of fake.requests) {
      expect(request.adjust).toBe('');
    }

    // 重复点击开始：不重复生成任务，也不重复下载
    await service.start();
    await waitFor(() => !service?.isRunning());
    expect(countTasks(db).total).toBe(4);
    expect(fake.requests).toHaveLength(2);
  });

  it('任务键幂等：重复生成不新增行', () => {
    const tasks = [
      { stockCode: '600519' as string | null, dataKind: 'raw_daily' as const },
      { stockCode: null, dataKind: 'calendar' as const },
    ];
    expect(insertPendingTasks(db, tasks, 1)).toBe(2);
    expect(insertPendingTasks(db, tasks, 2)).toBe(0);

    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.taskKey).toBe('600519:raw_daily');
    expect(getTask(db, buildTaskKey(null, 'calendar'))?.taskKey).toBe('__MARKET__:calendar');
  });

  it('连续失败 3 次自动重试后置为 failed 且不再排期', async () => {
    replaceTradingCalendar(db, CALENDAR, 'test');
    const fake = makeSdk({ codes: ['600519'], failAllKlines: true });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    await service.start();
    await waitFor(() => !service?.isRunning());

    const task = getTask(db, buildTaskKey('600519', 'raw_daily'));
    expect(task?.status).toBe('failed');
    expect(task?.retryCount).toBe(3);
    expect(task?.nextRetryAt).toBeNull();
    // 单任务「初始请求 + 3 次自动重试」，共 4 次
    expect(fake.requests).toHaveLength(4);

    expect(service.getStatus().state).toBe('failed');
    expect(service.getStatus().failedTasks.length).toBe(1);
  });

  it('重试失败只重置 failed 任务，success 任务与已写入数据保持不变', () => {
    seedIncrementalDb({ '600519': '2026-11-20', '000001': '2026-11-20' });
    upsertDailyRaw(
      db,
      '600519',
      [
        {
          tradeDate: '2026-11-17',
          open: 10,
          high: 11,
          low: 9,
          close: 10,
          volume: 1,
          amount: 1,
          turnoverRate: 1,
        },
      ],
      'test'
    );
    markTaskRetry(
      db,
      buildTaskKey('000001', 'raw_daily'),
      { retryCount: 3, nextRetryAt: null, error: '模拟失败' },
      2
    );

    const reset = resetFailedTasks(db, clock);
    expect(reset).toBe(1);

    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.status).toBe('success');
    expect(getTask(db, buildTaskKey('000001', 'raw_daily'))?.status).toBe('pending');
    expect(readDailyRaw(db, '600519')).toHaveLength(1);
  });

  it('断点恢复：running 回退 pending、控制状态 idle、不自动继续', async () => {
    seedIncrementalDb({ '600519': '2026-11-20', '000001': '2026-11-20' });
    // 模拟上次进程退出时仍在运行的任务
    executeMarket("UPDATE sync_state SET status = 'running' WHERE task_key = ?", [
      buildTaskKey('600519', 'raw_daily'),
    ], db);
    const fake = makeSdk({ codes: ['600519', '000001'] });

    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });
    service.recover();

    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.status).toBe('pending');
    expect(getMarketMeta('sync_control_state', db)).toBe('idle');
    expect(service.isRunning()).toBe(false);
    expect(fake.requests).toHaveLength(0);

    // 用户点击继续后只执行未完成任务
    await service.start();
    await waitFor(() => !service?.isRunning());
    expect(fake.requests).toHaveLength(1);
  });

  it('全量运行中拒绝增量更新', async () => {
    replaceTradingCalendar(db, CALENDAR, 'test');
    const fake = makeSdk({ blockKlines: true });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    await service.start();
    await waitFor(() => fake.requests.length > 0);

    const result = await service.incremental();
    expect(result.success).toBe(false);
    expect(result.error).toContain('全量回填尚未完成');

    service.stop();
    fake.releaseAll();
    await new Promise(resolve => setTimeout(resolve, 20));
  });
});

describe('手动增量补跑', () => {
  it('从各任务 last_success_date 的下一交易日补到最新交易日', async () => {
    seedIncrementalDb({ '600519': '2026-11-17', '000001': '2026-11-20' });
    const fake = makeSdk({ codes: ['600519', '000001'] });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const before = service.getStatus();
    expect(before.latestTradeDate).toBe('2026-11-24');
    expect(before.earliestMissingDate).toBe('2026-11-18');
    // 一证券一个任务：2 只证券 → 2 个待补任务
    expect(before.incrementalTaskCount).toBe(2);

    const result = await service.incremental();
    expect(result.success).toBe(true);

    await waitFor(() => !service?.isRunning());

    // 每只证券只发一次原始日线请求；起点前移一个交易日用于识别区间首日除权
    expect(fake.requests).toHaveLength(2);
    const starts = new Map<string, string | undefined>();
    for (const request of fake.requests) {
      expect(request.adjust).toBe('');
      expect(request.endDate).toBe('20261124');
      starts.set(request.symbol, request.startDate);
    }
    // 600519：11-17 的下一交易日 11-18，请求起点前移到 11-17
    expect(starts.get('sh600519')).toBe('20261117');
    // 000001：11-20 的下一交易日 11-23，请求起点前移到 11-20
    expect(starts.get('sz000001')).toBe('20261120');
  });

  it('增量区间内发生除权除息时用库内原始日线重算因子，不补拉全历史', async () => {
    seedFactorIncrementalDb();
    const fake = makeRawSdk({
      rawCloses: { ...SEED_RAW_CLOSES, ...NEW_RAW_CLOSES_WITH_SPLIT },
      impliedPrev: { '2026-11-23': 10.1 / 2 },
    });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const result = await service.incremental();
    expect(result.success).toBe(true);
    await waitFor(() => !service?.isRunning());

    // 只发一次增量请求，不再补拉全历史 qfq
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].adjust).toBe('');
    expect(fake.requests[0].startDate).toBe('20261119');
    expect(fake.requests.some(request => request.startDate === '19900101')).toBe(false);

    const qfq = readAdjustFactors(db, '600519', 'qfq');
    const hfq = readAdjustFactors(db, '600519', 'hfq');
    expect(qfq.size).toBe(6);
    // 除权后前复权基准整体重标定：事件前 × 0.5
    expect(qfq.get('2026-11-17')).toBeCloseTo(0.5, 2);
    expect(qfq.get('2026-11-19')).toBeCloseTo(0.5, 2);
    expect(qfq.get('2026-11-24')).toBeCloseTo(1, 2);
    // 后复权历史保持基准，事件后 × 2
    expect(hfq.get('2026-11-19')).toBeCloseTo(1, 2);
    expect(hfq.get('2026-11-24')).toBeCloseTo(2, 2);
  });

  it('增量区间无除权除息时只追加新区间因子，历史因子保持不变', async () => {
    seedFactorIncrementalDb();
    // 历史因子刻意与「本地重算」不同：用于证明无事件时既不覆盖历史，也只沿用最近值
    replaceAdjustFactors(
      db,
      '600519',
      Object.keys(SEED_RAW_CLOSES).map(tradeDate => ({ tradeDate, qfqFactor: 0.5, hfqFactor: 2 }))
    );
    const fake = makeRawSdk({ rawCloses: { ...SEED_RAW_CLOSES, ...NEW_RAW_CLOSES } });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const result = await service.incremental();
    expect(result.success).toBe(true);
    await waitFor(() => !service?.isRunning());

    // 单次增量请求，无全历史补拉
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests.some(request => request.startDate === '19900101')).toBe(false);

    const qfq = readAdjustFactors(db, '600519', 'qfq');
    expect(qfq.size).toBe(6);
    expect(qfq.get('2026-11-17')).toBeCloseTo(0.5, 2);
    // 无事件：新区间沿用库内最近的因子值
    expect(qfq.get('2026-11-24')).toBeCloseTo(0.5, 2);
    expect(readAdjustFactors(db, '600519', 'hfq').get('2026-11-24')).toBeCloseTo(2, 2);
  });

  it('无除权事件时增量刷新不读取全历史因子', async () => {
    seedFactorIncrementalDb();
    const fake = makeRawSdk({ rawCloses: { ...SEED_RAW_CLOSES, ...NEW_RAW_CLOSES } });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const readAllSpy = vi.spyOn(marketRepositoryModule, 'readAdjustFactors');
    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());
    expect(readAllSpy).not.toHaveBeenCalled();
    readAllSpy.mockRestore();

    expect(readAdjustFactors(db, '600519', 'qfq').size).toBe(6);
  });

  it('库内无因子时增量刷新走全量重算', async () => {
    seedFactorIncrementalDb();
    const fake = makeRawSdk({ rawCloses: { ...SEED_RAW_CLOSES, ...NEW_RAW_CLOSES } });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });
    executeMarket('DELETE FROM adjust_factors', [], db);

    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());

    const qfq = readAdjustFactors(db, '600519', 'qfq');
    expect(qfq.size).toBe(6);
    expect(qfq.get('2026-11-24')).toBeCloseTo(1, 3);
  });

  it('已追平最新交易日时不生成任务', async () => {
    seedIncrementalDb({ '600519': '2026-11-24', '000001': '2026-11-24' });
    const fake = makeSdk();
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    expect(service.getStatus().incrementalTaskCount).toBe(0);
    const result = await service.incremental();
    expect(result.success).toBe(true);
    expect(fake.requests).toHaveLength(0);
    expect(service.isRunning()).toBe(false);
  });

  it('新增证券缺少任务时拒绝增量，继续全量回填会补建任务', async () => {
    seedIncrementalDb({ '600519': '2026-11-24', '000001': '2026-11-24' });
    saveSecurities(
      db,
      [
        {
          code: '300750',
          exchange: 'SZ',
          name: '宁德时代',
          listDate: '2018-06-11',
          delistDate: null,
          isActive: true,
          codeSource: 'manual',
          fetchedAt: 2,
        },
      ],
      2
    );

    const fake = makeSdk({ codes: ['600519', '000001'] });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const rejected = await service.incremental();
    expect(rejected.success).toBe(false);
    expect(rejected.error).toContain('尚未生成日线任务');

    await service.start();
    await waitFor(() => !service?.isRunning());

    expect(getTask(db, buildTaskKey('300750', 'raw_daily'))?.status).toBe('success');
    // 新增证券只补一个日线任务，一次请求
    expect(fake.requests.filter(request => request.symbol === 'sz300750')).toHaveLength(1);
  });

  it('存在未完成全量任务时拒绝增量', async () => {
    seedIncrementalDb({ '000001': '2026-11-24' });
    const fake = makeSdk();
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const result = await service.incremental();
    expect(result.success).toBe(false);
    expect(result.error).toContain('全量回填');
    expect(fake.requests).toHaveLength(0);
  });

  it('增量运行中拒绝全量回填', async () => {
    seedIncrementalDb({ '600519': '2026-11-17', '000001': '2026-11-17' });
    const fake = makeSdk({ blockKlines: true });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const started = await service.incremental();
    expect(started.success).toBe(true);
    await waitFor(() => fake.requests.length > 0);

    const result = await service.start();
    expect(result.success).toBe(false);
    expect(result.error).toContain('增量更新正在进行中');

    service.stop();
    fake.releaseAll();
    await new Promise(resolve => setTimeout(resolve, 20));
  });

  it('增量日线通过一次批量请求完成多只证券并推进各自断点', async () => {
    seedIncrementalDb({ '600519': '2026-11-17', '000001': '2026-11-17' });
    const fake = makeBatchSdk();
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());

    expect(fake.batchRequests).toHaveLength(1);
    expect([...fake.batchRequests[0].symbols].sort()).toEqual(['sh600519', 'sz000001']);
    expect(fake.batchRequests[0].startDate).toBe('20261117');
    expect(fake.batchRequests[0].endDate).toBe('20261124');
    expect(fake.requests).toHaveLength(0);

    for (const code of ['600519', '000001']) {
      expect(getTask(db, buildTaskKey(code, 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
    }
    const raw = readDailyRaw(db, '600519');
    expect(raw.some(row => row.tradeDate === '2026-11-18')).toBe(true);
    expect(raw.every(row => row.tradeDate >= '2026-11-18')).toBe(true);
  });

  it('基金任务落后于最新交易日时按断点参与增量补跑', async () => {
    seedIncrementalDb({ '600519': '2026-11-24', '000001': '2026-11-24' });
    saveSecurities(
      db,
      [
        {
          code: '588000',
          exchange: 'SH',
          name: '科创50ETF华夏',
          listDate: '2020-11-16',
          delistDate: null,
          isActive: true,
          codeSource: 'sse_name',
          fetchedAt: 1,
        },
      ],
      1
    );
    insertPendingTasks(db, [{ stockCode: '588000', dataKind: 'raw_daily' }], 1);
    markTaskSuccess(db, buildTaskKey('588000', 'raw_daily'), '2026-11-19', 1);

    const fake = makeBatchSdk();
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());

    // 只补基金，股票已是最新交易日
    expect(fake.batchRequests).toHaveLength(1);
    expect(fake.batchRequests[0].symbols).toEqual(['sh588000']);
    expect(fake.batchRequests[0].startDate).toBe('20261119');
    expect(fake.batchRequests[0].endDate).toBe('20261124');
    expect(fake.requests).toHaveLength(0);

    expect(getTask(db, buildTaskKey('588000', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
    const raw = readDailyRaw(db, '588000');
    expect(raw.every(row => row.tradeDate >= '2026-11-20')).toBe(true);
    expect(raw.some(row => row.tradeDate === '2026-11-24')).toBe(true);
  });

  it('批量预取请求按限速器节奏发出', async () => {
    const securities: MarketSecurityInput[] = Array.from({ length: 51 }, (_, index) => ({
      code: String(600000 + index),
      exchange: 'SH',
      name: `测试${index}`,
      listDate: null,
      delistDate: null,
      isActive: true,
      codeSource: 'manual',
      fetchedAt: 1,
    }));
    saveSecurities(db, securities, 1);
    replaceTradingCalendar(db, CALENDAR, 'test');
    insertPendingTasks(
      db,
      securities.map(security => ({ stockCode: security.code, dataKind: 'raw_daily' as const })),
      1
    );
    for (const security of securities) {
      markTaskSuccess(db, buildTaskKey(security.code, 'raw_daily'), '2026-11-17', 1);
    }

    const fake = makeBatchSdk();
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());

    expect(fake.batchRequests).toHaveLength(2);
    expect(fake.batchRequests[1].at - fake.batchRequests[0].at).toBeGreaterThanOrEqual(333);
  });

  it('中断的增量续跑在 start() 中复用批量预取', async () => {
    seedIncrementalDb({ '600519': '2026-11-23', '000001': '2026-11-23' });
    setTasksPending(
      db,
      [buildTaskKey('600519', 'raw_daily'), buildTaskKey('000001', 'raw_daily')],
      1
    );
    setMarketMeta({ sync_mode: 'incremental' }, db);
    const fake = makeBatchSdk();
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    expect((await service.start()).success).toBe(true);
    await waitFor(() => !service?.isRunning());

    expect(fake.batchRequests).toHaveLength(1);
    expect([...fake.batchRequests[0].symbols].sort()).toEqual(['sh600519', 'sz000001']);
    expect(fake.batchRequests[0].startDate).toBe('20261123');
    expect(fake.batchRequests[0].endDate).toBe('20261124');
    expect(fake.requests).toHaveLength(0);
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
    expect(getTask(db, buildTaskKey('000001', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
  });

  it('增量模式 pending 任务可通过 incremental() 恢复并批量预取', async () => {
    seedIncrementalDb({ '600519': '2026-11-23', '000001': '2026-11-23' });
    setTasksPending(
      db,
      [buildTaskKey('600519', 'raw_daily'), buildTaskKey('000001', 'raw_daily')],
      1
    );
    setMarketMeta({ sync_mode: 'incremental' }, db);
    const fake = makeBatchSdk();
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());

    expect(fake.batchRequests).toHaveLength(1);
    expect(fake.requests).toHaveLength(0);
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
    expect(getTask(db, buildTaskKey('000001', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
  });

  it('全量模式存在 pending 时仍拒绝增量', async () => {
    seedIncrementalDb({ '600519': '2026-11-23', '000001': '2026-11-23' });
    setTasksPending(
      db,
      [buildTaskKey('600519', 'raw_daily'), buildTaskKey('000001', 'raw_daily')],
      1
    );
    setMarketMeta({ sync_mode: 'full' }, db);
    const fake = makeBatchSdk();
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const result = await service.incremental();
    expect(result.success).toBe(false);
    expect(result.error).toContain('全量回填');
    expect(fake.batchRequests).toHaveLength(0);
    expect(fake.requests).toHaveLength(0);
  });

  it('增量模式下缺少 last_success_date 仍拒绝', async () => {
    seedIncrementalDb({ '600519': '2026-11-23' });
    setMarketMeta({ sync_mode: 'incremental' }, db);
    const fake = makeBatchSdk();
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const result = await service.incremental();
    expect(result.success).toBe(false);
    expect(result.error).toContain('全量回填');
    expect(fake.batchRequests).toHaveLength(0);
  });

  it('增量恢复清理已无真实缺口的 pending 任务', async () => {
    seedIncrementalDb({ '600519': '2026-11-24', '000001': '2026-11-24' });
    setTasksPending(
      db,
      [buildTaskKey('600519', 'raw_daily'), buildTaskKey('000001', 'raw_daily')],
      1
    );
    setMarketMeta({ sync_mode: 'incremental' }, db);
    const fake = makeBatchSdk();
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    expect((await service.incremental()).success).toBe(true);

    expect(fake.batchRequests).toHaveLength(0);
    expect(fake.requests).toHaveLength(0);
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.status).toBe('success');
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
    expect(getTask(db, buildTaskKey('000001', 'raw_daily'))?.status).toBe('success');
    expect(getTask(db, buildTaskKey('000001', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
  });

  it('增量恢复清理停牌覆盖的 pending 任务但不推进断点', async () => {
    seedIncrementalDb({ '600519': '2026-11-09', '000001': '2026-11-24' });
    const openEvent: SuspensionEventRow = {
      stockCode: '600519',
      suspendDate: '2026-11-10',
      expectedResumeDate: null,
      actualResumeDate: null,
      reason: '测试停牌',
      source: 'test',
      sourceUpdatedAt: null,
      fetchedAt: 1,
      updatedAt: 1,
    };
    setTasksPending(
      db,
      [buildTaskKey('600519', 'raw_daily'), buildTaskKey('000001', 'raw_daily')],
      1
    );
    setMarketMeta({ sync_mode: 'incremental' }, db);
    const fake = makeBatchSdk();
    service = createMarketSyncService({
      db,
      sdk: fake.sdk,
      fetchText,
      now,
      sleep,
      suspension: suspensionOf([openEvent], 'ok'),
    });

    expect((await service.incremental()).success).toBe(true);

    expect(fake.batchRequests).toHaveLength(0);
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.status).toBe('success');
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-09');
    expect(getTask(db, buildTaskKey('000001', 'raw_daily'))?.status).toBe('success');
  });

  it('批次重试耗尽后回退单股请求', async () => {
    seedIncrementalDb({ '600519': '2026-11-17', '000001': '2026-11-17' });
    const fake = makeBatchSdk({ failBatch: true });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());

    // 初始请求 + 3 次重试 = 4 次批量请求，之后才回退单股
    expect(fake.batchRequests).toHaveLength(4);
    expect(fake.requests).toHaveLength(2);
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.status).toBe('success');
  });

  it('批量首次失败后重试成功则写入缓存，不回退单股', async () => {
    seedIncrementalDb({ '600519': '2026-11-17', '000001': '2026-11-17' });
    const fake = makeBatchSdk({ failBatchTimes: 1 });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep, random: () => 0 });

    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());

    expect(fake.batchRequests).toHaveLength(2);
    expect(fake.requests).toHaveLength(0);
    for (const code of ['600519', '000001']) {
      expect(getTask(db, buildTaskKey(code, 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
    }
  });

  it('批量重试按 1s/2s/4s 递增退避，并计入限速最小间隔', async () => {
    seedIncrementalDb({ '600519': '2026-11-17', '000001': '2026-11-17' });
    const fake = makeBatchSdk({ failBatch: true });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep, random: () => 0 });

    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());

    expect(fake.batchRequests).toHaveLength(4);
    // 抖动固定为 0 时三次退避为 1000/2000/4000ms，远大于限速的 333ms
    const gaps = fake.batchRequests.slice(1).map((request, index) => request.at - fake.batchRequests[index].at);
    expect(gaps[0]).toBe(1000);
    expect(gaps[1]).toBe(2000);
    expect(gaps[2]).toBe(4000);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(333);
  });

  it('HTTP 404 错误同样触发批量重试', async () => {
    seedIncrementalDb({ '600519': '2026-11-17', '000001': '2026-11-17' });
    const notFound = makeBatchSdk({ failBatchTimes: 1, batchError: new Error('HTTP 404 Not Found') });
    service = createMarketSyncService({ db, sdk: notFound.sdk, fetchText, now, sleep, random: () => 0 });

    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());

    expect(notFound.batchRequests).toHaveLength(2);
    expect(notFound.requests).toHaveLength(0);
  });

  it('响应解析异常同样触发批量重试', async () => {
    seedIncrementalDb({ '600519': '2026-11-17', '000001': '2026-11-17' });
    const parseError = makeBatchSdk({ failBatchTimes: 1, batchError: new Error('搜狐历史数据响应不是数组') });
    service = createMarketSyncService({ db, sdk: parseError.sdk, fetchText, now, sleep, random: () => 0 });

    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());

    expect(parseError.batchRequests).toHaveLength(2);
    expect(parseError.requests).toHaveLength(0);
  });

  it('退避等待期间收到停止信号则放弃剩余重试与后续批次', async () => {
    seedIncrementalDb({ '600519': '2026-11-17', '000001': '2026-11-17' });
    const fake = makeBatchSdk({ failBatch: true });
    let stoppingService: MarketSyncService | null = null;
    const stopMidRetry = async (ms: number): Promise<void> => {
      // 第一次退避 sleep 时触发停止，之后不再发起重试或后续批次
      stoppingService?.stop();
      await sleep(ms);
    };
    stoppingService = createMarketSyncService({
      db,
      sdk: fake.sdk,
      fetchText,
      now,
      sleep: stopMidRetry,
      random: () => 0,
    });
    service = stoppingService;

    expect((await service.incremental()).success).toBe(true);

    expect(fake.batchRequests).toHaveLength(1);
    expect(fake.requests).toHaveLength(0);
  });

  it('缺失代码不失败整批，按无数据推进断点', async () => {
    seedIncrementalDb({ '600519': '2026-11-17', '000001': '2026-11-17' });
    const missing = makeBatchSdk({ omitSymbols: ['sz000001'] });
    service = createMarketSyncService({ db, sdk: missing.sdk, fetchText, now, sleep });

    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());

    expect(missing.batchRequests).toHaveLength(1);
    expect(missing.requests).toHaveLength(0);
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.status).toBe('success');
    expect(getTask(db, buildTaskKey('000001', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
  });

  it('空对象式批量响应不失败整批，按无数据推进断点', async () => {
    seedIncrementalDb({ '600519': '2026-11-17', '000001': '2026-11-17' });
    const empty = makeBatchSdk({ emptyBatch: true });
    service = createMarketSyncService({ db, sdk: empty.sdk, fetchText, now, sleep });

    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());

    expect(empty.batchRequests).toHaveLength(1);
    expect(empty.requests).toHaveLength(0);
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
    expect(getTask(db, buildTaskKey('000001', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
  });

  it('单股兜底也失败时仍走既有 handleFailure', async () => {
    seedIncrementalDb({ '600519': '2026-11-17', '000001': '2026-11-17' });
    const fake = makeBatchSdk({ failBatch: true, failAllKlines: true });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());

    const task = getTask(db, buildTaskKey('600519', 'raw_daily'));
    expect(task?.status).toBe('failed');
    expect(task?.retryCount).toBeGreaterThan(0);
  });

  it('停牌覆盖任务不进批，停牌数据不可用时恢复进批', async () => {
    seedIncrementalDb({ '600519': '2026-11-09', '000001': '2026-11-24' });
    const openEvent: SuspensionEventRow = {
      stockCode: '600519',
      suspendDate: '2026-11-10',
      expectedResumeDate: null,
      actualResumeDate: null,
      reason: '测试停牌',
      source: 'test',
      sourceUpdatedAt: null,
      fetchedAt: 1,
      updatedAt: 1,
    };

    const coveredSdk = makeBatchSdk();
    service = createMarketSyncService({
      db,
      sdk: coveredSdk.sdk,
      fetchText,
      now,
      sleep,
      suspension: suspensionOf([openEvent], 'ok'),
    });
    expect((await service.incremental()).success).toBe(true);
    expect(coveredSdk.batchRequests).toHaveLength(0);
    expect(coveredSdk.requests).toHaveLength(0);
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-09');

    const conservativeSdk = makeBatchSdk();
    service = createMarketSyncService({
      db,
      sdk: conservativeSdk.sdk,
      fetchText,
      now,
      sleep,
      suspension: suspensionOf([openEvent], 'unavailable'),
    });
    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());
    expect(conservativeSdk.batchRequests).toHaveLength(1);
    expect(conservativeSdk.batchRequests[0].symbols).toContain('sh600519');
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
  });

  it('复牌后缺失尾部不再被覆盖，任务重新进入批次', async () => {
    seedIncrementalDb({ '600519': '2026-11-09', '000001': '2026-11-24' });
    const resumedEvent: SuspensionEventRow = {
      stockCode: '600519',
      suspendDate: '2026-11-10',
      expectedResumeDate: null,
      actualResumeDate: '2026-11-20',
      reason: '测试复牌',
      source: 'test',
      sourceUpdatedAt: null,
      fetchedAt: 1,
      updatedAt: 1,
    };
    const fake = makeBatchSdk();
    service = createMarketSyncService({
      db,
      sdk: fake.sdk,
      fetchText,
      now,
      sleep,
      suspension: suspensionOf([resumedEvent], 'ok'),
    });

    expect((await service.incremental()).success).toBe(true);
    await waitFor(() => !service?.isRunning());
    expect(fake.batchRequests).toHaveLength(1);
    expect(fake.batchRequests[0].symbols).toContain('sh600519');
  });
});

describe('真实待补任务明细', () => {
  function seedMixedDb(): void {
    seedIncrementalDb({ '600519': '2026-11-17', '000001': '2026-11-20' });
    const fund: MarketSecurityInput = {
      code: '510300',
      exchange: 'SH',
      name: '沪深300ETF',
      listDate: '2012-05-28',
      delistDate: null,
      isActive: true,
      codeSource: 'manual',
      fetchedAt: 1,
    };
    saveSecurities(db, [fund], 1);
    insertPendingTasks(db, [{ stockCode: fund.code, dataKind: 'raw_daily' }], 1);
    markTaskSuccess(db, buildTaskKey(fund.code, 'raw_daily'), '2026-11-18', 1);
  }

  it('条数与 incrementalTaskCount 一致，字段完整且股票排在基金之前', () => {
    seedMixedDb();
    service = createMarketSyncService({ db, sdk: makeSdk().sdk, fetchText, now, sleep });

    const items = service.getPendingTasks();
    expect(items).toHaveLength(service.getStatus().incrementalTaskCount);
    expect(items.map(item => item.stockCode)).toEqual(['600519', '000001', '510300']);
    expect(items.map(item => item.securityType)).toEqual(['STOCK', 'STOCK', 'FUND']);
    expect(items[0]).toMatchObject({
      stockCode: '600519',
      stockName: '贵州茅台',
      lastSuccessDate: '2026-11-17',
      firstMissingDate: '2026-11-18',
    });
  });

  it('停牌覆盖任务不出现在明细中', () => {
    seedIncrementalDb({ '600519': '2026-11-09', '000001': '2026-11-20' });
    const openEvent: SuspensionEventRow = {
      stockCode: '600519',
      suspendDate: '2026-11-10',
      expectedResumeDate: null,
      actualResumeDate: null,
      reason: '测试停牌',
      source: 'test',
      sourceUpdatedAt: null,
      fetchedAt: 1,
      updatedAt: 1,
    };
    service = createMarketSyncService({
      db,
      sdk: makeSdk().sdk,
      fetchText,
      now,
      sleep,
      suspension: suspensionOf([openEvent], 'ok'),
    });

    expect(service.getPendingTasks().map(item => item.stockCode)).toEqual(['000001']);
    expect(service.getStatus().incrementalTaskCount).toBe(1);
  });

  it('没有真实缺口时返回空数组', () => {
    seedIncrementalDb({ '600519': '2026-11-24', '000001': '2026-11-24' });
    service = createMarketSyncService({ db, sdk: makeSdk().sdk, fetchText, now, sleep });

    expect(service.getPendingTasks()).toEqual([]);
  });
});

describe('停复牌刷新不修改任务状态', () => {
  const openEvent: SuspensionEventRow = {
    stockCode: '600519',
    suspendDate: '2026-11-10',
    expectedResumeDate: null,
    actualResumeDate: null,
    reason: '测试停牌',
    source: 'test',
    sourceUpdatedAt: null,
    fetchedAt: 1,
    updatedAt: 1,
  };

  function seedPendingTasks(): void {
    seedIncrementalDb({ '600519': '2026-11-09', '000001': '2026-11-24' });
    setTasksPending(
      db,
      [buildTaskKey('600519', 'raw_daily'), buildTaskKey('000001', 'raw_daily')],
      1
    );
  }

  function createServiceWithSuspension(suspension: MarketSuspensionService): void {
    service = createMarketSyncService({ db, sdk: makeSdk().sdk, fetchText, now, sleep, suspension });
  }

  it('刷新成功不改任务状态与断点', async () => {
    seedPendingTasks();
    createServiceWithSuspension(suspensionOf([openEvent], 'ok'));

    const result = await service!.refreshSuspensions();

    expect(result.success).toBe(true);
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))).toMatchObject({
      status: 'pending',
      lastSuccessDate: '2026-11-09',
    });
    expect(getTask(db, buildTaskKey('000001', 'raw_daily'))?.status).toBe('pending');
  });

  it('刷新失败不改任务状态', async () => {
    seedPendingTasks();
    const suspension = suspensionOf([openEvent], 'ok');
    vi.mocked(suspension.refresh).mockResolvedValueOnce({ success: false, error: '刷新失败' });
    createServiceWithSuspension(suspension);

    await service!.refreshSuspensions();

    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.status).toBe('pending');
    expect(getTask(db, buildTaskKey('000001', 'raw_daily'))?.status).toBe('pending');
  });

  it('数据非 ok 不改任务状态', async () => {
    seedPendingTasks();
    createServiceWithSuspension(suspensionOf([openEvent], 'stale'));

    await service!.refreshSuspensions();

    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.status).toBe('pending');
  });

  it('同步运行中刷新不改任务状态', async () => {
    seedPendingTasks();
    setMarketMeta({ sync_control_state: 'running' }, db);
    createServiceWithSuspension(suspensionOf([openEvent], 'ok'));

    await service!.refreshSuspensions();

    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.status).toBe('pending');
  });
});

describe('刷新证券池', () => {
  function seedCompletedDb(): void {
    seedIncrementalDb({ '600519': '2026-11-24', '000001': '2026-11-24' });
    insertPendingTasks(
      db,
      [
        { stockCode: null, dataKind: 'active_codes' },
        { stockCode: null, dataKind: 'delisted_codes' },
        { stockCode: null, dataKind: 'calendar' },
      ],
      1
    );
    for (const kind of ['active_codes', 'delisted_codes', 'calendar'] as const) {
      markTaskSuccess(db, buildTaskKey(null, kind), '2026-11-20', 1);
    }
    setMarketMeta({ last_full_backfill_at: 42 }, db);
  }

  it('重跑证券池任务并补建新股日线任务，不重跑日历和已有证券', async () => {
    seedCompletedDb();
    const fake = makeSdk({
      codes: ['600519', '000001', '430047'],
      names: { bj430047: '北交所测试' },
    });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const result = await service.refreshUniverse();
    expect(result.success).toBe(true);
    expect(getMarketMeta('sync_mode', db)).toBe('universe');

    await waitFor(() => !service?.isRunning());

    const status = service.getStatus();
    expect(status.state).toBe('completed');
    expect(getMarketMeta('last_universe_refresh_at', db)).not.toBeNull();
    expect(getMarketMeta('last_full_backfill_at', db)).toBe('42');
    expect(getTask(db, buildTaskKey(null, 'calendar'))?.lastSuccessDate).toBe('2026-11-20');
    expect(listTradingCalendar(db)).toEqual(CALENDAR);

    expect(getTask(db, buildTaskKey('430047', 'raw_daily'))?.status).toBe('success');
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.status).toBe('success');
    expect(fake.requests.filter(request => request.symbol === 'bj430047')).toHaveLength(1);
    expect(
      fake.requests.filter(
        request => request.symbol === 'sh600519' || request.symbol === 'sz000001'
      )
    ).toHaveLength(0);

    const afterRefreshRequests = fake.requests.length;
    const incremental = await service.incremental();
    expect(incremental.success).toBe(true);
    expect(fake.requests).toHaveLength(afterRefreshRequests);

    await service.start();
    await waitFor(() => !service?.isRunning());
    expect(getMarketMeta('sync_mode', db)).toBe('full');
  });

  it('证券池纳入场内基金后为其生成日线任务，股票任务状态不变', async () => {
    seedCompletedDb();
    const fake = makeSdk({
      codes: ['600519', '000001', '588000'],
      names: { sh588000: '科创50ETF华夏' },
    });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const result = await service.refreshUniverse();
    expect(result.success).toBe(true);
    await waitFor(() => !service?.isRunning());

    expect(getSecurity(db, '588000')).toMatchObject({
      exchange: 'SH',
      type: 'FUND',
      codeSource: 'sdk_active',
    });
    expect(getTask(db, buildTaskKey('588000', 'raw_daily'))?.status).toBe('success');
    expect(getTask(db, buildTaskKey('588000', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');

    // 已有股票任务不被重置，也不重复下载
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.status).toBe('success');
    expect(getTask(db, buildTaskKey('600519', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
    expect(fake.requests.filter(request => request.symbol === 'sh600519')).toHaveLength(0);
    expect(fake.requests.filter(request => request.symbol === 'sh588000')).toHaveLength(1);
  });

  it('重复刷新不产生重复任务，也不重复下载', async () => {
    seedCompletedDb();
    const fake = makeSdk({
      codes: ['600519', '000001', '430047'],
      names: { bj430047: '北交所测试' },
    });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    await service.refreshUniverse();
    await waitFor(() => !service?.isRunning());
    const total = countTasks(db).total;
    const requests = fake.requests.length;

    await service.refreshUniverse();
    await waitFor(() => !service?.isRunning());

    expect(countTasks(db).total).toBe(total);
    expect(fake.requests).toHaveLength(requests);
  });

  it('证券池任务失败时中止，不补建日线任务', async () => {
    seedCompletedDb();
    const fake = makeSdk({ codes: [] });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const result = await service.refreshUniverse();
    expect(result.success).toBe(false);
    expect(result.error).toContain('证券池同步失败');
    expect(getMarketMeta('sync_control_state', db)).toBe('failed');
    expect(getTask(db, buildTaskKey(null, 'calendar'))?.status).toBe('success');
    expect(getTask(db, buildTaskKey('430047', 'raw_daily'))).toBeNull();
    expect(fake.requests).toHaveLength(0);
  });

  it('刷新运行期间拒绝全量回填与增量更新', async () => {
    seedCompletedDb();
    const fake = makeSdk({
      codes: ['600519', '000001', '430047'],
      names: { bj430047: '北交所测试' },
      blockKlines: true,
    });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    await service.refreshUniverse();
    await waitFor(() => fake.requests.length > 0);

    const full = await service.start();
    expect(full.success).toBe(false);
    expect(full.error).toContain('刷新证券池');

    const incremental = await service.incremental();
    expect(incremental.success).toBe(false);
    expect(incremental.error).toContain('刷新证券池');

    service.stop();
    fake.releaseAll();
    await new Promise(resolve => setTimeout(resolve, 20));
  });

  it('全量回填运行期间拒绝刷新证券池', async () => {
    replaceTradingCalendar(db, CALENDAR, 'test');
    const fake = makeSdk({ blockKlines: true });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    await service.start();
    await waitFor(() => fake.requests.length > 0);

    const result = await service.refreshUniverse();
    expect(result.success).toBe(false);
    expect(result.error).toContain('同步正在进行中');

    service.stop();
    fake.releaseAll();
    await new Promise(resolve => setTimeout(resolve, 20));
  });
});

describe('直连更新证券名录', () => {
  it('只写 securities 与同步时间，不创建任务、不改控制状态、不启动调度', async () => {
    const fake = makeSdk({ codes: ['600519'], names: { sh600519: '贵州茅台' } });
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const result = await service.refreshSecuritiesDirect();

    expect(result.success).toBe(true);
    expect(result.total).toBe(1);
    expect(result.active).toBe(1);
    expect(getSecurity(db, '600519')).toMatchObject({ exchange: 'SH', name: '贵州茅台' });
    expect(getMarketMeta('securities_synced_at', db)).not.toBeNull();

    expect(countTasks(db).total).toBe(0);
    expect(getMarketMeta('sync_control_state', db)).toBeNull();
    expect(getMarketMeta('sync_mode', db)).toBeNull();
    expect(service.isRunning()).toBe(false);
    expect(fake.requests).toHaveLength(0);
    expect(listTradingCalendar(db)).toEqual([]);
  });
});

describe('日线转换', () => {
  it('过滤区间外数据、按日期去重并保留源口径字段', () => {
    const bars = toDailyBars(
      [
        {
          date: '2026-11-16',
          open: 1,
          high: 1,
          low: 1,
          close: 1,
          volume: 1,
          amount: 1,
          amplitude: 1,
          changePercent: 1,
          change: 1,
          turnoverRate: 1,
        },
        {
          date: '2026-11-17',
          open: 2,
          high: 3,
          low: 1,
          close: 2,
          volume: 1,
          amount: 1,
          amplitude: 5,
          changePercent: 2,
          change: 0.2,
          turnoverRate: 3,
        },
      ],
      '2026-11-17',
      '2026-11-24'
    );

    expect(bars).toHaveLength(1);
    expect(bars[0].tradeDate).toBe('2026-11-17');
    expect(bars[0].amplitude).toBe(5);
    expect(bars[0].changePercent).toBe(2);
    expect(bars[0].changeAmount).toBe(0.2);
  });
});

describe('日历读取', () => {
  it('行情库日历按升序返回', () => {
    replaceTradingCalendar(db, ['2026-11-24', '2026-11-17'], 'test');
    expect(listTradingCalendar(db)).toEqual(['2026-11-17', '2026-11-24']);
  });

  it('因子全量替换后可用', () => {
    replaceAdjustFactors(db, '600519', [
      { tradeDate: '2026-11-17', qfqFactor: 1, hfqFactor: 1 },
      { tradeDate: '2026-11-18', qfqFactor: 1, hfqFactor: 1 },
    ]);
    expect(
      Number(
        queryMarketValue<number>("SELECT COUNT(*) FROM adjust_factors WHERE stock_code = '600519'", [], db)
      )
    ).toBe(2);
  });
});

describe('手动更新交易日历', () => {
  it('写入条数、缓存失效、不创建任务、不改控制状态', async () => {
    replaceTradingCalendar(db, ['2026-11-24'], 'test');
    expect(getTradingCalendarCached(db)).toEqual(['2026-11-24']);

    const fake = makeSdk();
    let calendarCalls = 0;
    const sdk: MarketSdkLike = {
      ...fake.sdk,
      async getTradingCalendar() {
        calendarCalls += 1;
        return ['2026-11-24', '2026-11-25'];
      },
    };
    setMarketMeta({ sync_control_state: 'idle', sync_mode: 'full' }, db);
    service = createMarketSyncService({ db, sdk, fetchText, now, sleep });

    const result = await service.refreshCalendar();
    expect(result).toEqual({ success: true, written: 2 });
    expect(calendarCalls).toBe(1);
    expect(getTradingCalendarCached(db)).toEqual(['2026-11-24', '2026-11-25']);
    expect(countTasks(db).total).toBe(0);
    expect(getMarketMeta('sync_control_state', db)).toBe('idle');
    expect(getMarketMeta('sync_mode', db)).toBe('full');
    expect(service.isRunning()).toBe(false);
  });

  it('数据源失败时保留原有日历', async () => {
    replaceTradingCalendar(db, ['2026-11-24'], 'test');
    const fake = makeSdk();
    const sdk: MarketSdkLike = {
      ...fake.sdk,
      async getTradingCalendar() {
        throw new Error('模拟日历源故障');
      },
    };
    service = createMarketSyncService({ db, sdk, fetchText, now, sleep });

    const result = await service.refreshCalendar();
    expect(result.success).toBe(false);
    expect(result.error).toContain('模拟日历源故障');
    expect(listTradingCalendar(db)).toEqual(['2026-11-24']);
    expect(countTasks(db).total).toBe(0);
  });

  it('全量回填不执行日历任务且不修改日历表', async () => {
    replaceTradingCalendar(db, CALENDAR, 'test');
    const fake = makeSdk({ names: { '600519': '贵州茅台', '000001': '平安银行' } });
    let calendarCalls = 0;
    const sdk: MarketSdkLike = {
      ...fake.sdk,
      async getTradingCalendar() {
        calendarCalls += 1;
        return [...CALENDAR, '2026-11-25'];
      },
    };
    service = createMarketSyncService({ db, sdk, fetchText, now, sleep });

    const result = await service.start();
    expect(result.success).toBe(true);
    await waitFor(() => !service?.isRunning());

    expect(getTask(db, buildTaskKey(null, 'calendar'))).toBeNull();
    expect(calendarCalls).toBe(0);
    expect(listTradingCalendar(db)).toEqual(CALENDAR);
    expect(countTasks(db).total).toBe(4);
  });

  it('日历为空时全量回填提示先更新交易日历', async () => {
    const fake = makeSdk();
    service = createMarketSyncService({ db, sdk: fake.sdk, fetchText, now, sleep });

    const result = await service.start();
    expect(result).toEqual({ success: false, error: '交易日历为空，请先更新交易日历' });
    expect(fake.requests).toHaveLength(0);
    expect(countTasks(db).total).toBe(0);
  });
});
