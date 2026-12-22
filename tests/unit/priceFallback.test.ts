import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WatchlistStock } from '../../electron/database';
import type { KlineFallbackQuote } from '../../electron/services/marketRepository';
import type { CachedRealtimeQuote, PriceResult } from '../../electron/services/priceFetcher';

const mocks = vi.hoisted(() => ({
  readLatestRawQuotes: vi.fn(),
  getLastTradingDay: vi.fn(),
  send: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{
      isDestroyed: () => false,
      webContents: { send: mocks.send },
    }],
  },
  Notification: { isSupported: () => false },
}));

vi.mock('electron-log', () => ({
  default: {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  },
}));

vi.mock('../../electron/database', () => ({
  loadConfig: () => ({}),
}));

vi.mock('../../electron/marketDatabase', () => ({
  getMarketDb: () => ({}) as never,
}));

vi.mock('../../electron/services/marketRepository', () => ({
  readLatestRawQuotes: mocks.readLatestRawQuotes,
}));

vi.mock('../../electron/services/tradingDay', () => ({
  getLastTradingDay: mocks.getLastTradingDay,
}));

import {
  filterQuotesByDate,
  getLocalDateString,
  getPreviousTradingDay,
  mergeQuoteUpdates,
  parseIndexData,
  publishQuoteUpdates,
  recordSuccessfulRealtimeQuotes,
  sendIndexUpdate,
} from '../../electron/services/priceFetcher';
import { checkAndTriggerAlert } from '../../electron/services/alertService';

const PREVIOUS_DAY = '2026-11-26';
const TIMESTAMP = '2026-11-27T08:00:00.000Z';
const TODAY = '2026-11-27';
const CACHED_TIMESTAMP = '2026-11-27T02:00:00.000Z';

function stock(code: string, monitorEnabled = false): WatchlistStock {
  return {
    id: 1,
    stockCode: code,
    stockName: code,
    buyThreshold: 1,
    sellThreshold: 10000,
    monitorEnabled,
    createdAt: '',
    updatedAt: '',
    sortOrder: 0,
  };
}

function quote(overrides: Partial<KlineFallbackQuote> = {}): KlineFallbackQuote {
  return {
    tradeDate: PREVIOUS_DAY,
    open: 10,
    high: 11,
    low: 9,
    close: 10.5,
    changeAmount: 0.5,
    changePercent: 5,
    ...overrides,
  };
}

function failedResult(code: string): PriceResult {
  return {
    stockCode: `sh${code}`,
    price: 0,
    openPrice: 0,
    highPrice: 0,
    lowPrice: 0,
    prevClosePrice: 0,
    success: false,
    error: '数据源未返回该代码',
  };
}

function successfulResult(code: string): PriceResult {
  return {
    stockCode: `sh${code}`,
    price: 12,
    openPrice: 11,
    highPrice: 13,
    lowPrice: 10,
    prevClosePrice: 11,
    success: true,
  };
}

function cachedQuote(overrides: Partial<CachedRealtimeQuote> = {}): CachedRealtimeQuote {
  return {
    stockCode: '600519',
    price: 12.5,
    openPrice: 12,
    highPrice: 13,
    lowPrice: 11,
    prevClosePrice: 12,
    priceChange: 0.5,
    priceChangePercent: 4.17,
    timestamp: CACHED_TIMESTAMP,
    cacheDate: TODAY,
    ...overrides,
  };
}

function successfulIndexResult(code: string, price: number): PriceResult {
  return {
    stockCode: code,
    price,
    openPrice: price - 1,
    highPrice: price + 1,
    lowPrice: price - 2,
    prevClosePrice: price - 1,
    success: true,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getLastTradingDay.mockResolvedValue('20261126');
});

describe('getPreviousTradingDay', () => {
  it('以昨日为基准并转换为 YYYY-MM-DD', async () => {
    await expect(getPreviousTradingDay(new Date(2026, 10, 27))).resolves.toBe(PREVIOUS_DAY);
    expect(mocks.getLastTradingDay).toHaveBeenCalledTimes(1);
    const base = mocks.getLastTradingDay.mock.calls[0][0] as Date;
    expect(base.getDate()).toBe(26);
  });
});

describe('mergeQuoteUpdates', () => {
  it('实时价有效时优先使用实时值', () => {
    const updates = mergeQuoteUpdates(
      [successfulResult('600519')],
      [stock('600519')],
      new Map([['600519', quote()]]),
      PREVIOUS_DAY,
      TIMESTAMP
    );

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      stockCode: '600519',
      price: 12,
      priceChange: 1,
      priceChangePercent: 9.09,
    });
  });

  it('实时失败时用最新日 K 补齐整行，空字段保持 null', () => {
    const updates = mergeQuoteUpdates(
      [failedResult('600519')],
      [stock('600519')],
      new Map([['600519', quote({ high: null, changeAmount: null, changePercent: null })]]),
      PREVIOUS_DAY,
      TIMESTAMP
    );

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      stockCode: '600519',
      price: 10.5,
      openPrice: 10,
      highPrice: null,
      lowPrice: 9,
      prevClosePrice: null,
      priceChange: null,
      priceChangePercent: null,
      timestamp: TIMESTAMP,
    });
  });

  it('日 K 陈旧或收盘价无效时不产生回退价', () => {
    const fallback = new Map<string, KlineFallbackQuote>([
      ['000001', quote({ tradeDate: '2026-11-25' })],
      ['600519', quote({ close: 0 })],
    ]);

    const updates = mergeQuoteUpdates(
      [failedResult('000001'), failedResult('600519')],
      [stock('000001'), stock('600519')],
      fallback,
      PREVIOUS_DAY,
      TIMESTAMP
    );

    expect(updates).toEqual([]);
  });

  it('整批失败且无可用回退时下发结果为空', () => {
    const updates = mergeQuoteUpdates(
      [failedResult('600519')],
      [stock('600519')],
      new Map(),
      PREVIOUS_DAY,
      TIMESTAMP
    );

    expect(updates).toEqual([]);
  });

  it('未请求列表中的股票代码被忽略', () => {
    const updates = mergeQuoteUpdates(
      [successfulResult('999999')],
      [stock('600519')],
      new Map(),
      PREVIOUS_DAY,
      TIMESTAMP
    );

    expect(updates).toEqual([]);
  });
});

describe('publishQuoteUpdates', () => {
  it('回退结果进入下发链路，未监控股不产生告警', () => {
    const update = mergeQuoteUpdates(
      [failedResult('600519')],
      [stock('600519')],
      new Map([['600519', quote()]]),
      PREVIOUS_DAY,
      TIMESTAMP
    )[0];

    publishQuoteUpdates([stock('600519')], [update]);

    expect(mocks.send).toHaveBeenCalledWith('prices:update', [update]);
    expect(mocks.send).not.toHaveBeenCalledWith('alert:trigger', expect.anything());
  });

  it('空结果不推送，保留界面已有价格', () => {
    publishQuoteUpdates([stock('600519')], []);

    expect(mocks.send).not.toHaveBeenCalled();
  });
});

describe('alertService 空阈值安全', () => {
  it('监控开启但任一阈值为空时不触发告警', () => {
    checkAndTriggerAlert(
      { ...stock('600600', true), buyThreshold: null, sellThreshold: 20 },
      1
    );
    checkAndTriggerAlert(
      { ...stock('600601', true), buyThreshold: null, sellThreshold: null },
      1
    );

    expect(mocks.send).not.toHaveBeenCalledWith('alert:trigger', expect.anything());
  });

  it('阈值完整合法时仍按原规则触发告警', () => {
    checkAndTriggerAlert(
      { ...stock('600602', true), buyThreshold: 10, sellThreshold: 20 },
      9
    );

    expect(mocks.send).toHaveBeenCalledWith('alert:trigger', expect.objectContaining({
      stockCode: '600602',
      alertType: 'BUY',
      threshold: 10,
    }));
  });
});

describe('当日实时价缓存', () => {
  it('getLocalDateString 使用本地日历日', () => {
    expect(getLocalDateString(new Date(2026, 10, 27, 10, 30))).toBe(TODAY);
  });

  it('filterQuotesByDate 跨天失效且不修改原缓存', () => {
    const stale = cachedQuote({ cacheDate: '2026-11-26' });
    const cache = new Map<string, CachedRealtimeQuote>([['600519', stale]]);

    expect(filterQuotesByDate(cache, TODAY).size).toBe(0);
    expect(cache.get('600519')).toBe(stale);
  });

  it('仅成功且现价有效的实时快照写入缓存', () => {
    const cache = new Map<string, CachedRealtimeQuote>();
    const zeroPrice = { ...successfulResult('000001'), price: 0 };

    recordSuccessfulRealtimeQuotes(
      [successfulResult('600519'), failedResult('600519'), zeroPrice],
      cache,
      TODAY,
      TIMESTAMP
    );

    expect(cache.size).toBe(1);
    expect(cache.get('600519')).toMatchObject({
      stockCode: '600519',
      price: 12,
      openPrice: 11,
      highPrice: 13,
      lowPrice: 10,
      prevClosePrice: 11,
      priceChange: 1,
      priceChangePercent: 9.09,
      timestamp: TIMESTAMP,
      cacheDate: TODAY,
    });
  });
});

describe('mergeQuoteUpdates 当日缓存回退', () => {
  it('失败时优先复用当日缓存整行并沿用快照时间戳', () => {
    const cached = cachedQuote();
    const updates = mergeQuoteUpdates(
      [failedResult('600519')],
      [stock('600519')],
      new Map([['600519', quote()]]),
      PREVIOUS_DAY,
      TIMESTAMP,
      new Map([['600519', cached]])
    );

    expect(updates).toEqual([{
      stockCode: '600519',
      price: 12.5,
      openPrice: 12,
      highPrice: 13,
      lowPrice: 11,
      prevClosePrice: 12,
      priceChange: 0.5,
      priceChangePercent: 4.17,
      timestamp: CACHED_TIMESTAMP,
    }]);
  });

  it('跨天缓存不参与回退时使用日 K', () => {
    const cache = new Map<string, CachedRealtimeQuote>([
      ['600519', cachedQuote({ cacheDate: '2026-11-26' })],
    ]);
    const updates = mergeQuoteUpdates(
      [failedResult('600519')],
      [stock('600519')],
      new Map([['600519', quote()]]),
      PREVIOUS_DAY,
      TIMESTAMP,
      filterQuotesByDate(cache, TODAY)
    );

    expect(updates).toMatchObject([{ price: 10.5, timestamp: TIMESTAMP }]);
  });

  it('日 K 回退价和缓存回退价都不写回缓存', () => {
    const cache = new Map<string, CachedRealtimeQuote>([['600519', cachedQuote()]]);

    mergeQuoteUpdates(
      [failedResult('000001'), failedResult('600519')],
      [stock('000001'), stock('600519')],
      new Map([['000001', quote({ close: 10 })], ['600519', quote()]]),
      PREVIOUS_DAY,
      TIMESTAMP,
      cache
    );

    expect(cache.has('000001')).toBe(false);
    expect(cache.get('600519')).toMatchObject({ price: 12.5, timestamp: CACHED_TIMESTAMP });
  });
});

describe('指数当日缓存', () => {
  it('指数失败时仅复用当日成功数据', () => {
    parseIndexData([successfulIndexResult('sh000001', 3200)], TIMESTAMP, TODAY);

    sendIndexUpdate([], 'error', '数据更新失败', TODAY);

    expect(mocks.send).toHaveBeenCalledWith('index:update', expect.objectContaining({
      status: 'error',
      indices: [expect.objectContaining({ code: 'sh000001', price: 3200 })],
    }));
  });

  it('跨天失败不复用旧数据，成功刷新后按新日期复用', () => {
    parseIndexData([successfulIndexResult('sh000001', 3200)], TIMESTAMP, '2026-11-26');

    sendIndexUpdate([], 'error', '数据更新失败', TODAY);
    expect(mocks.send).toHaveBeenCalledWith('index:update', expect.objectContaining({
      indices: [],
      status: 'error',
    }));

    mocks.send.mockClear();
    parseIndexData([successfulIndexResult('sh000001', 3300)], TIMESTAMP, TODAY);
    sendIndexUpdate([], 'error', '数据更新失败', TODAY);
    expect(mocks.send).toHaveBeenCalledWith('index:update', expect.objectContaining({
      indices: [expect.objectContaining({ price: 3300 })],
      status: 'error',
    }));
  });
});
