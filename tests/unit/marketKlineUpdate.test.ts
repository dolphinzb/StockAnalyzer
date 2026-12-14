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

import { openMarketDatabase, type MarketDatabase } from '../../electron/marketDatabase';
import {
  createMarketSyncService,
  type MarketSyncService,
} from '../../electron/services/marketDataSyncService';
import {
  listSecurities,
  readAdjustFactors,
  readDailyRaw,
  readDerivedPeriods,
  replaceAdjustFactors,
  replaceTradingCalendar,
  saveSecurities,
  upsertDailyRaw,
} from '../../electron/services/marketRepository';
import type { GapNavigator } from '../../electron/services/marketGapNavigator';
import type { MarketKlineItem, MarketSdkLike } from '../../electron/services/marketSdkClient';
import { invalidateTradingCalendarCache } from '../../electron/services/tradingCalendarCache';

const CALENDAR = [
  '2024-01-02',
  '2024-01-03',
  '2024-01-04',
  '2024-01-05',
  '2024-01-08',
  '2024-01-09',
  '2024-01-10',
  '2024-01-11',
  '2024-01-12',
];

/** 2024-01-15 10:00（本地）：最新交易日为 2024-01-12 */
const BASE_TIME = new Date(2024, 0, 15, 10, 0, 0).getTime();

let db: MarketDatabase;
let service: MarketSyncService | null = null;

beforeEach(() => {
  db = openMarketDatabase(':memory:', true);
  invalidateTradingCalendarCache();
  replaceTradingCalendar(db, CALENDAR, 'test');
});

afterEach(() => {
  service = null;
  db.close();
});

function ymdToIso(ymd: string): string {
  return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
}

/** 模拟搜狐规则：请求起点当天没有数据直接返回空；eventDates 为除权日 */
function sohuBars(
  dataDates: ReadonlySet<string>,
  start: string,
  end: string,
  eventDates: ReadonlySet<string> = new Set()
): MarketKlineItem[] {
  if (!dataDates.has(start)) {
    return [];
  }
  return CALENDAR.filter(date => date >= start && date <= end && dataDates.has(date)).map(date => {
    const isEvent = eventDates.has(date);
    return {
      date,
      open: 10,
      high: 10,
      low: 10,
      close: 10,
      volume: 100,
      amount: 100,
      amplitude: 0,
      changePercent: isEvent ? -50 : 0,
      // 除权日：隐含前收 5，与上一根收盘 10 形成 0.5 的事件因子
      change: isEvent ? 5 : 0,
      turnoverRate: 0,
    };
  });
}

function makeSdk(
  dataDates: ReadonlySet<string>,
  failingCodes: ReadonlySet<string> = new Set(),
  eventDates: ReadonlySet<string> = new Set()
): MarketSdkLike {
  return {
    async getHistoryKline(symbol, options) {
      const code = symbol.replace(/^(sh|sz|bj)/i, '');
      if (failingCodes.has(code)) {
        throw new Error('模拟数据源失败');
      }
      return sohuBars(
        dataDates,
        ymdToIso(options.startDate ?? ''),
        ymdToIso(options.endDate ?? ''),
        eventDates
      );
    },
    async getAShareCodeList() {
      return [];
    },
    async getTradingCalendar() {
      return [...CALENDAR];
    },
    async search() {
      return [];
    },
  };
}

function makeNavigator(dataDates: ReadonlySet<string>): GapNavigator {
  return {
    fetchDates: async (_security, start, end) =>
      Array.from(dataDates)
        .filter(date => date >= start && date <= end)
        .sort(),
  };
}

function seedSecurity(
  code: string,
  options: { exchange?: 'SH' | 'SZ' | 'BJ'; isActive?: boolean } = {}
): void {
  saveSecurities(
    db,
    [
      {
        code,
        exchange:
          options.exchange ?? (code.startsWith('5') || code.startsWith('6') ? 'SH' : 'SZ'),
        name: `证券${code}`,
        listDate: '2020-01-01',
        delistDate: null,
        isActive: options.isActive ?? true,
        codeSource: 'sse_name',
        fetchedAt: 1,
      },
    ],
    1
  );
}

/** 构造一根原始日线（测试用） */
function rawBar(tradeDate: string, close = 10): {
  tradeDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  amount: number;
  turnoverRate: number;
} {
  return {
    tradeDate,
    open: close,
    high: close,
    low: close,
    close,
    volume: 1,
    amount: 1,
    turnoverRate: 0,
  };
}

function createService(
  dataDates: ReadonlySet<string>,
  failingCodes?: ReadonlySet<string>,
  eventDates?: ReadonlySet<string>,
  now: () => number = () => BASE_TIME
): MarketSyncService {
  return createServiceWithSdk(makeSdk(dataDates, failingCodes, eventDates), dataDates, now);
}

function createServiceWithSdk(
  sdk: MarketSdkLike,
  dataDates: ReadonlySet<string>,
  now: () => number = () => BASE_TIME
): MarketSyncService {
  service = createMarketSyncService({
    db,
    sdk,
    navigator: makeNavigator(dataDates),
    fetchText: async () => '',
    now,
    sleep: async () => undefined,
  });
  return service;
}

describe('证券名录筛选', () => {
  it('按在市、退市与全部三种范围返回对应证券', () => {
    seedSecurity('600519');
    seedSecurity('000001');
    seedSecurity('000002', { isActive: false });

    expect(listSecurities(db, { activeOnly: true }).map(item => item.code)).toEqual([
      '000001',
      '600519',
    ]);
    expect(listSecurities(db, { delistedOnly: true }).map(item => item.code)).toEqual(['000002']);
    expect(listSecurities(db).map(item => item.code)).toEqual(['000001', '000002', '600519']);
  });

  it('activeOnly 与 delistedOnly 同时为 true 时拒绝', () => {
    expect(() => listSecurities(db, { activeOnly: true, delistedOnly: true })).toThrow(
      /不能同时为 true/
    );
  });
});

describe('单只证券区间更新', () => {
  it('只写用户区间，锚点不落库，并重建因子与周/月线', async () => {
    seedSecurity('600519');
    // 锚点日已有数据且值不同：更新后必须保持原值，证明锚点没有被写入
    upsertDailyRaw(
      db,
      '600519',
      [
        {
          tradeDate: '2024-01-05',
          open: 99,
          high: 99,
          low: 99,
          close: 99,
          volume: 1,
          amount: 1,
          turnoverRate: 0,
        },
      ],
      'test'
    );

    const sync = createService(new Set(CALENDAR));
    const result = await sync.updateKlineRange({
      scope: 'stock',
      stockCode: '600519',
      startDate: '2024-01-08',
      endDate: '2024-01-12',
    });

    expect(result.success).toBe(true);
    expect(result.barsWritten).toBe(5);
    expect(result.firstDate).toBe('2024-01-08');
    expect(result.latestDate).toBe('2024-01-12');

    const rows = readDailyRaw(db, '600519');
    expect(rows.map(row => row.tradeDate)).toEqual([
      '2024-01-05',
      '2024-01-08',
      '2024-01-09',
      '2024-01-10',
      '2024-01-11',
      '2024-01-12',
    ]);
    expect(rows[0].close).toBe(99);

    expect(readAdjustFactors(db, '600519', 'qfq').size).toBe(6);
    expect(readDerivedPeriods(db, '600519', 'weekly').length).toBeGreaterThan(0);
    expect(readDerivedPeriods(db, '600519', 'monthly').length).toBeGreaterThan(0);
    // 不经过任务机制
  });

  it('起点无数据时通过日期探针续拉', async () => {
    seedSecurity('510090', { exchange: 'SH' });
    const dataDates = new Set([
      '2024-01-08',
      '2024-01-09',
      '2024-01-10',
      '2024-01-11',
      '2024-01-12',
    ]);
    const sync = createService(dataDates);

    const result = await sync.updateKlineRange({
      scope: 'stock',
      stockCode: '510090',
      startDate: '2024-01-05',
      endDate: '2024-01-12',
    });

    expect(result.success).toBe(true);
    expect(result.barsWritten).toBe(5);
    expect(result.requests).toBeGreaterThan(1);
    expect(readDailyRaw(db, '510090').map(row => row.tradeDate)).toEqual([
      '2024-01-08',
      '2024-01-09',
      '2024-01-10',
      '2024-01-11',
      '2024-01-12',
    ]);
  });

  it('单只范围允许更新退市证券', async () => {
    seedSecurity('000002', { isActive: false });
    const sync = createService(new Set(CALENDAR));

    const result = await sync.updateKlineRange({
      scope: 'stock',
      stockCode: '000002',
      startDate: '2024-01-08',
      endDate: '2024-01-12',
    });

    expect(result.success).toBe(true);
    expect(result.barsWritten).toBe(5);
    expect(readDailyRaw(db, '000002')).toHaveLength(5);
  });

  it('单只更新失败时 failed 仅含该证券一条', async () => {
    seedSecurity('600519');
    const sync = createService(new Set(CALENDAR), new Set(['600519']));

    const result = await sync.updateKlineRange({
      scope: 'stock',
      stockCode: '600519',
      startDate: '2024-01-08',
      endDate: '2024-01-12',
    });

    expect(result.success).toBe(false);
    expect(result.failedCount).toBe(1);
    expect(result.failed).toHaveLength(1);
    expect(result.failed?.[0]?.stockCode).toBe('600519');
    expect(result.failed?.[0]?.stockName).toBe('证券600519');
    expect(result.failed?.[0]?.error).toContain('模拟数据源失败');
  });
});

describe('因子维护策略', () => {
  const RANGE = { startDate: '2024-01-08', endDate: '2024-01-12' };

  it('尾部无事件时只写增量因子并沿用锚点', async () => {
    seedSecurity('600519');
    upsertDailyRaw(db, '600519', [rawBar('2024-01-05')], 'test');
    replaceAdjustFactors(db, '600519', [
      { tradeDate: '2024-01-05', qfqFactor: 2, hfqFactor: 3 },
    ]);

    const sync = createService(new Set(CALENDAR));
    const result = await sync.updateKlineRange({
      scope: 'stock',
      stockCode: '600519',
      ...RANGE,
    });

    expect(result.success).toBe(true);
    const qfq = readAdjustFactors(db, '600519', 'qfq');
    const hfq = readAdjustFactors(db, '600519', 'hfq');
    for (const date of ['2024-01-08', '2024-01-09', '2024-01-10', '2024-01-11', '2024-01-12']) {
      expect(qfq.get(date)).toBe(2);
      expect(hfq.get(date)).toBe(3);
    }
    // 锚点自身未被改动
    expect(qfq.get('2024-01-05')).toBe(2);
    expect(hfq.get('2024-01-05')).toBe(3);
  });

  it('区间内出现除权事件时全历史重算', async () => {
    seedSecurity('600519');
    upsertDailyRaw(db, '600519', [rawBar('2024-01-05')], 'test');
    replaceAdjustFactors(db, '600519', [
      { tradeDate: '2024-01-05', qfqFactor: 2, hfqFactor: 3 },
    ]);

    const sync = createService(new Set(CALENDAR), undefined, new Set(['2024-01-08']));
    const result = await sync.updateKlineRange({
      scope: 'stock',
      stockCode: '600519',
      ...RANGE,
    });

    expect(result.success).toBe(true);
    const qfq = readAdjustFactors(db, '600519', 'qfq');
    const hfq = readAdjustFactors(db, '600519', 'hfq');
    // 事件因子 0.5：锚点的 qfq 变为 0.5，事件日的 hfq 变为 2
    expect(qfq.get('2024-01-05')).toBeCloseTo(0.5);
    expect(hfq.get('2024-01-08')).toBeCloseTo(2);
  });

  it('锚点因子缺失时全历史重算', async () => {
    seedSecurity('600519');
    upsertDailyRaw(db, '600519', [rawBar('2024-01-05')], 'test');

    const sync = createService(new Set(CALENDAR));
    const result = await sync.updateKlineRange({
      scope: 'stock',
      stockCode: '600519',
      ...RANGE,
    });

    expect(result.success).toBe(true);
    expect(readAdjustFactors(db, '600519', 'qfq').get('2024-01-08')).toBe(1);
  });

  it('旧因子与沿用值不一致时全历史重算', async () => {
    seedSecurity('600519');
    upsertDailyRaw(db, '600519', [rawBar('2024-01-05')], 'test');
    replaceAdjustFactors(db, '600519', [
      { tradeDate: '2024-01-05', qfqFactor: 2, hfqFactor: 3 },
      // 区间内已有因子与锚点不同：说明旧数据中的事件已被修正
      { tradeDate: '2024-01-08', qfqFactor: 4, hfqFactor: 5 },
    ]);

    const sync = createService(new Set(CALENDAR));
    const result = await sync.updateKlineRange({
      scope: 'stock',
      stockCode: '600519',
      ...RANGE,
    });

    expect(result.success).toBe(true);
    expect(readAdjustFactors(db, '600519', 'qfq').get('2024-01-05')).toBe(1);
  });

  it('区间之后已有数据时全历史重算', async () => {
    seedSecurity('600519');
    upsertDailyRaw(db, '600519', [rawBar('2024-01-05'), rawBar('2024-01-12')], 'test');
    replaceAdjustFactors(db, '600519', [
      { tradeDate: '2024-01-05', qfqFactor: 2, hfqFactor: 3 },
      { tradeDate: '2024-01-12', qfqFactor: 2, hfqFactor: 3 },
    ]);

    const sync = createService(new Set(CALENDAR));
    const result = await sync.updateKlineRange({
      scope: 'stock',
      stockCode: '600519',
      startDate: '2024-01-08',
      endDate: '2024-01-11',
    });

    expect(result.success).toBe(true);
    expect(readAdjustFactors(db, '600519', 'qfq').get('2024-01-05')).toBe(1);
  });
});

describe('全市场区间更新', () => {
  it('只遍历在市证券，单只失败不中断', async () => {
    seedSecurity('600519', { exchange: 'SH' });
    seedSecurity('000001', { exchange: 'SZ' });
    seedSecurity('000002', { exchange: 'SZ', isActive: false });

    const sync = createService(new Set(CALENDAR), new Set(['000001']));
    const result = await sync.updateKlineRange({
      scope: 'market',
      startDate: '2024-01-08',
      endDate: '2024-01-12',
    });

    expect(result.totalSecurities).toBe(2);
    expect(result.processed).toBe(2);
    expect(result.successCount).toBe(1);
    expect(result.failedCount).toBe(1);
    expect(result.success).toBe(false);
    expect(result.failed?.[0]?.stockCode).toBe('000001');

    expect(readDailyRaw(db, '600519')).toHaveLength(5);
    expect(readDailyRaw(db, '000001')).toHaveLength(0);
    expect(readDailyRaw(db, '000002')).toHaveLength(0);
  });

  it('100 只失败时全量返回，failed 与 failedCount 均为 100', async () => {
    // 100 只证券全部失败，验证失败清单不设条数上限
    const codes = Array.from({ length: 100 }, (_, index) =>
      String(index + 1).padStart(6, '0')
    );
    codes.forEach(code => seedSecurity(code));
    const sync = createService(new Set(CALENDAR), new Set(codes));

    const result = await sync.updateKlineRange({
      scope: 'market',
      startDate: '2024-01-08',
      endDate: '2024-01-12',
    });

    expect(result.processed).toBe(100);
    expect(result.failedCount).toBe(100);
    expect(result.failed).toHaveLength(100);
    expect(new Set(result.failed?.map(item => item.stockCode))).toEqual(new Set(codes));
    expect(result.success).toBe(false);
  });

  it('指定退市范围时只遍历退市证券', async () => {
    seedSecurity('600519', { exchange: 'SH' });
    seedSecurity('000002', { exchange: 'SZ', isActive: false });

    const sync = createService(new Set(CALENDAR));
    const result = await sync.updateKlineRange({
      scope: 'market',
      universe: 'delisted',
      startDate: '2024-01-08',
      endDate: '2024-01-12',
    });

    expect(result.totalSecurities).toBe(1);
    expect(result.processed).toBe(1);
    expect(result.successCount).toBe(1);
    expect(result.failedCount).toBe(0);
    expect(result.success).toBe(true);
    expect(readDailyRaw(db, '000002')).toHaveLength(5);
    expect(readDailyRaw(db, '600519')).toHaveLength(0);
  });

  it('退市证券无数据时按写入 0 条成功处理', async () => {
    seedSecurity('000002', { exchange: 'SZ', isActive: false });

    const sync = createService(new Set());
    const result = await sync.updateKlineRange({
      scope: 'market',
      universe: 'delisted',
      startDate: '2024-01-08',
      endDate: '2024-01-12',
    });

    expect(result.success).toBe(true);
    expect(result.processed).toBe(1);
    expect(result.successCount).toBe(1);
    expect(result.failedCount).toBe(0);
    expect(result.barsWritten).toBe(0);
    expect(readDailyRaw(db, '000002')).toHaveLength(0);
  });

  it('退市范围为空时返回可读错误', async () => {
    seedSecurity('600519', { exchange: 'SH' });

    const sync = createService(new Set(CALENDAR));
    const result = await sync.updateKlineRange({
      scope: 'market',
      universe: 'delisted',
      startDate: '2024-01-08',
      endDate: '2024-01-12',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('退市证券');
  });
});

describe('全市场按批预取', () => {
  /** 51 只证券覆盖 50 只/批的两批边界 */
  const BATCH_CODES = Array.from({ length: 51 }, (_, index) => String(600000 + index));
  const BATCH_DATES = new Set(CALENDAR);

  /** 库内已写入的原始日线条数，用于验证批间串行 */
  function totalRawBars(): number {
    return BATCH_CODES.reduce((sum, code) => sum + readDailyRaw(db, code).length, 0);
  }

  it('超过 50 只时按批预取并即时处理，第二批请求前第一批已写库', async () => {
    for (const code of BATCH_CODES) {
      seedSecurity(code);
    }
    const sdk = makeSdk(BATCH_DATES);
    const rawBarsAtBatchRequest: number[] = [];
    sdk.getHistoryKlines = async symbols => {
      rawBarsAtBatchRequest.push(totalRawBars());
      const bySymbol = new Map<string, MarketKlineItem[]>();
      for (const symbol of symbols) {
        bySymbol.set(symbol, sohuBars(BATCH_DATES, '2024-01-05', '2024-01-12'));
      }
      return bySymbol;
    };

    const sync = createServiceWithSdk(sdk, BATCH_DATES);
    const result = await sync.updateKlineRange({
      scope: 'market',
      startDate: '2024-01-08',
      endDate: '2024-01-12',
    });

    // 两批：首批请求时库内还没有任何写入；第二批请求时首批 50 只已处理完
    expect(rawBarsAtBatchRequest).toHaveLength(2);
    expect(rawBarsAtBatchRequest[0]).toBe(0);
    expect(rawBarsAtBatchRequest[1]).toBe(50 * 5);
    expect(result.totalSecurities).toBe(51);
    expect(result.processed).toBe(51);
    expect(result.successCount).toBe(51);
    expect(result.barsWritten).toBe(51 * 5);
  });

  it('批量请求全部失败时回退单股请求，计数与写入不受影响', async () => {
    for (const code of BATCH_CODES) {
      seedSecurity(code);
    }
    const sdk = makeSdk(BATCH_DATES);
    let batchCalls = 0;
    sdk.getHistoryKlines = async () => {
      batchCalls += 1;
      throw new Error('模拟批量失败');
    };

    // 重试退避依赖时间推进，否则 sleep 立即返回会原地空转
    let clock = BASE_TIME;
    const sync = createServiceWithSdk(sdk, BATCH_DATES, () => (clock += 1000));
    const result = await sync.updateKlineRange({
      scope: 'market',
      startDate: '2024-01-08',
      endDate: '2024-01-12',
    });

    // 2 批 ×（1 次初始 + 3 次重试）
    expect(batchCalls).toBe(8);
    expect(result.processed).toBe(51);
    expect(result.successCount).toBe(51);
    expect(result.failedCount).toBe(0);
    expect(result.barsWritten).toBe(51 * 5);
  });
});
