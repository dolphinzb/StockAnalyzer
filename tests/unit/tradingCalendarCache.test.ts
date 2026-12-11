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
import { replaceTradingCalendar } from '../../electron/services/marketRepository';
import {
  getTradingCalendarCached,
  invalidateTradingCalendarCache,
} from '../../electron/services/tradingCalendarCache';

let db: MarketDatabase;

beforeEach(() => {
  db = openMarketDatabase(':memory:', true);
  invalidateTradingCalendarCache();
});

afterEach(() => {
  invalidateTradingCalendarCache();
  db.close();
});

describe('交易日历共享缓存', () => {
  it('同一本地日复用缓存，失效后重新读库', () => {
    replaceTradingCalendar(db, ['2026-11-24'], 'test');
    expect(getTradingCalendarCached(db)).toEqual(['2026-11-24']);

    replaceTradingCalendar(db, ['2026-11-25'], 'test');
    expect(getTradingCalendarCached(db)).toEqual(['2026-11-24']);

    invalidateTradingCalendarCache();
    expect(getTradingCalendarCached(db)).toEqual(['2026-11-25']);
  });

  it('空结果不缓存，写入后立即可见', () => {
    expect(getTradingCalendarCached(db)).toEqual([]);

    replaceTradingCalendar(db, ['2026-11-24'], 'test');
    expect(getTradingCalendarCached(db)).toEqual(['2026-11-24']);
  });
});
