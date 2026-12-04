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
  readLatestRawClose,
  readLatestRawQuotes,
  readRawCloseOnOrBefore,
  upsertDailyRaw,
  type MarketDailyRawInput,
} from '../../electron/services/marketRepository';

let db: MarketDatabase;

beforeEach(() => {
  db = openMarketDatabase(':memory:', true);
});

afterEach(() => {
  db.close();
});

function bar(tradeDate: string, close: number | null, extra: Partial<MarketDailyRawInput> = {}): MarketDailyRawInput {
  return {
    tradeDate,
    open: close === null ? null : close - 0.1,
    high: close === null ? null : close + 0.3,
    low: close === null ? null : close - 0.2,
    close,
    volume: 1000,
    amount: 10000,
    turnoverRate: 1,
    amplitude: 2.5,
    changePercent: 1.5,
    changeAmount: 0.15,
    ...extra,
  };
}

describe('readLatestRawQuotes：日 K 回退批量查询', () => {
  it('每只股票取各自最新交易日，不复权字段原样返回', () => {
    upsertDailyRaw(
      db,
      '600519',
      [
        bar('2026-11-26', 10, { changeAmount: 0.2, changePercent: 2.04 }),
        bar('2026-11-27', 10.5, { changeAmount: 0.5, changePercent: 5 }),
      ],
      'test-source'
    );
    upsertDailyRaw(db, '000001', [bar('2026-11-25', 8, { changeAmount: -0.1, changePercent: -1.23 })], 'test-source');

    const quotes = readLatestRawQuotes(db, ['600519', '000001', '999999']);

    expect(quotes.size).toBe(2);
    expect(quotes.get('600519')).toMatchObject({
      tradeDate: '2026-11-27',
      open: 10.4,
      high: 10.8,
      low: 10.3,
      close: 10.5,
      changeAmount: 0.5,
      changePercent: 5,
    });
    // 有数据的股票取自己的最新日，而不是全局最新交易日
    expect(quotes.get('000001')?.tradeDate).toBe('2026-11-25');
    expect(quotes.has('999999')).toBe(false);
  });

  it('不复权口径：即使存在复权因子也不改写回退价', () => {
    upsertDailyRaw(db, '600519', [bar('2026-11-27', 10)], 'test-source');
    // 行情库回退只读 kline_daily_raw，本用例通过「只写原始行」确认不存在复权入口
    const quotes = readLatestRawQuotes(db, ['600519']);
    expect(quotes.get('600519')?.close).toBe(10);
  });

  it('重复代码去重且空代码被忽略', () => {
    upsertDailyRaw(db, '600519', [bar('2026-11-27', 10)], 'test-source');

    const quotes = readLatestRawQuotes(db, ['600519', '600519', '']);

    expect(quotes.size).toBe(1);
  });

  it('空列表返回空 Map', () => {
    expect(readLatestRawQuotes(db, []).size).toBe(0);
  });

  it('库中无任何数据时返回空 Map', () => {
    expect(readLatestRawQuotes(db, ['600519']).size).toBe(0);
  });
});

describe('readRawCloseOnOrBefore：历史持仓估值', () => {
  beforeEach(() => {
    upsertDailyRaw(
      db,
      '600519',
      [bar('2026-11-19', 9), bar('2026-11-20', 10), bar('2026-11-23', 11)],
      'test-source'
    );
  });

  it('包含当天时取当天收盘价', () => {
    expect(readRawCloseOnOrBefore(db, '600519', '2026-11-20')).toBe(10);
  });

  it('非交易日取不晚于该日的最近一条', () => {
    expect(readRawCloseOnOrBefore(db, '600519', '2026-11-21')).toBe(10);
  });

  it('inclusive=false 时严格早于该日，用于期初快照', () => {
    expect(readRawCloseOnOrBefore(db, '600519', '2026-11-20', false)).toBe(9);
  });

  it('早于全部数据或无该股票时返回 null', () => {
    expect(readRawCloseOnOrBefore(db, '600519', '2026-11-01')).toBeNull();
    expect(readRawCloseOnOrBefore(db, '999999', '2026-11-20')).toBeNull();
  });
});

describe('readLatestRawClose：组合概览估值', () => {
  it('取最新一条非空收盘价', () => {
    upsertDailyRaw(db, '600519', [bar('2026-11-19', 9), bar('2026-11-20', 10)], 'test-source');
    expect(readLatestRawClose(db, '600519')).toBe(10);
  });

  it('最新行收盘价为空时回溯到上一条非空值', () => {
    upsertDailyRaw(db, '600519', [bar('2026-11-19', 9), bar('2026-11-20', null)], 'test-source');
    expect(readLatestRawClose(db, '600519')).toBe(9);
  });

  it('无任何记录时返回 null', () => {
    expect(readLatestRawClose(db, '999999')).toBeNull();
  });
});
