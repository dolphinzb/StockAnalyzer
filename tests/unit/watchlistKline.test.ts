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

import type { MarketDatabase } from '../../electron/marketDatabase';
import { openMarketDatabase } from '../../electron/marketDatabase';
import {
  rebuildDerivedPeriods,
  replaceAdjustFactors,
  upsertDailyRaw,
  type MarketDailyRawInput,
} from '../../electron/services/marketRepository';

let db: MarketDatabase | null = null;
let marketDbError: string | null = null;

vi.mock('../../electron/marketDatabase', async importOriginal => {
  const actual = await importOriginal<typeof import('../../electron/marketDatabase')>();
  return {
    ...actual,
    getMarketDb: () => {
      if (marketDbError !== null) {
        throw new Error(marketDbError);
      }
      return db as MarketDatabase;
    },
  };
});

import { readWatchlistKline, toKlineData, toMarketAdjust } from '../../electron/services/watchlistKline';

beforeEach(() => {
  db = openMarketDatabase(':memory:', true);
  marketDbError = null;
});

afterEach(() => {
  db?.close();
  db = null;
  marketDbError = null;
});

function bar(tradeDate: string, close: number, extra: Partial<MarketDailyRawInput> = {}): MarketDailyRawInput {
  return {
    tradeDate,
    open: close,
    high: close + 0.4,
    low: close - 0.2,
    close,
    volume: 1000,
    amount: 10000,
    turnoverRate: 1.5,
    amplitude: 4,
    changePercent: 1.98,
    changeAmount: 0.2,
    ...extra,
  };
}

function seedDaily(): void {
  upsertDailyRaw(
    db as MarketDatabase,
    '600519',
    [
      bar('2026-11-20', 10, { changeAmount: -0.13, changePercent: -1.25, amplitude: 3.5 }),
      bar('2026-11-19', 10.13),
    ],
    'test-source'
  );
}

describe('复权口径映射', () => {
  it('自选股复权类型映射到行情库口径', () => {
    expect(toMarketAdjust('')).toBe('none');
    expect(toMarketAdjust('qfq')).toBe('qfq');
  });
});

describe('MarketKlineBar → KlineData 适配', () => {
  it('补齐元字段且量价、涨跌字段原样直传', () => {
    const result = toKlineData(
      [
        {
          tradeDate: '2026-12-03',
          open: 10.1,
          high: 10.5,
          low: 9.9,
          close: 10.3,
          volume: 500,
          amount: 5150,
          turnoverRate: 2.1,
          amplitude: 5.8,
          changePercent: 1.98,
          changeAmount: 0.2,
        },
      ],
      '600519',
      'qfq'
    );

    expect(result).toEqual([
      {
        id: 1,
        stockCode: '600519',
        tradeDate: '2026-12-03',
        adjustType: 'qfq',
        open: 10.1,
        close: 10.3,
        high: 10.5,
        low: 9.9,
        volume: 500,
        amount: 5150,
        amplitude: 5.8,
        changePercent: 1.98,
        changeAmount: 0.2,
        turnoverRate: 2.1,
        createdAt: '',
        updatedAt: '',
      },
    ]);
  });

  it('id 按结果集递增，不复权回显空字符串', () => {
    const bars = [
      { tradeDate: '2026-11-19', open: 1, high: 1, low: 1, close: 1, volume: null, amount: null, turnoverRate: null, amplitude: null, changePercent: null, changeAmount: null },
      { tradeDate: '2026-11-20', open: 2, high: 2, low: 2, close: 2, volume: null, amount: null, turnoverRate: null, amplitude: null, changePercent: null, changeAmount: null },
    ];

    const result = toKlineData(bars, '000001', '');
    expect(result.map(item => item.id)).toEqual([1, 2]);
    expect(result.every(item => item.adjustType === '')).toBe(true);
  });
});

describe('readWatchlistKline', () => {
  it('不复权日线读行情库已存储的涨跌字段，按交易日升序', () => {
    seedDaily();

    const result = readWatchlistKline('600519', '', 'd');
    expect(result.map(item => item.tradeDate)).toEqual(['2026-11-19', '2026-11-20']);
    expect(result[0].stockCode).toBe('600519');
    expect(result[0].changeAmount).toBe(0.2);
    expect(result[1].changeAmount).toBe(-0.13);
    expect(result[1].changePercent).toBe(-1.25);
    expect(result[1].amplitude).toBe(3.5);
  });

  it('前复权日线应用因子，不复权取值不变', () => {
    seedDaily();
    replaceAdjustFactors(
      db as MarketDatabase,
      '600519',
      [
        { tradeDate: '2026-11-19', qfqFactor: 1, hfqFactor: 1 },
        { tradeDate: '2026-11-20', qfqFactor: 2, hfqFactor: 2 },
      ],
      'test-factor'
    );

    const adjusted = readWatchlistKline('600519', 'qfq', 'd');
    expect(adjusted.map(item => item.close)).toEqual([10.13, 20]);
    expect(adjusted[0].adjustType).toBe('qfq');

    const raw = readWatchlistKline('600519', '', 'd');
    expect(raw.map(item => item.close)).toEqual([10.13, 10]);
  });

  it('行情库无该股票数据时返回空数组', () => {
    expect(readWatchlistKline('999999', 'qfq', 'd')).toEqual([]);
  });

  it('行情库不可用时返回空数组而不抛错', () => {
    marketDbError = '行情库未初始化';
    expect(readWatchlistKline('600519', '', 'd')).toEqual([]);
  });

  it('空股票代码直接返回空数组', () => {
    expect(readWatchlistKline('', '', 'd')).toEqual([]);
  });

  it('周线返回的 tradeDate 为周期结束日', () => {
    upsertDailyRaw(
      db as MarketDatabase,
      '600519',
      [bar('2026-11-23', 10), bar('2026-11-24', 11), bar('2026-11-27', 12)],
      'test-source'
    );
    rebuildDerivedPeriods(db as MarketDatabase, '600519', 'weekly', {
      calendar: ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27'],
    });

    const weekly = readWatchlistKline('600519', '', 'w');
    expect(weekly).toHaveLength(1);
    expect(weekly[0].tradeDate).toBe('2026-11-27');
    expect(weekly[0].close).toBe(12);
    expect(weekly[0].adjustType).toBe('');
  });
});
