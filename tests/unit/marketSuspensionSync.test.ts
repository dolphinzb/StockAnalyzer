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
  insertPendingTasks,
  markTaskSuccess,
  replaceTradingCalendar,
  saveSecurities,
  type SuspensionEventRow,
} from '../../electron/services/marketRepository';
import { createMarketSyncService, type MarketSyncService } from '../../electron/services/marketDataSyncService';
import type { MarketSuspensionService } from '../../electron/services/marketSuspensionService';
import type { MarketSdkLike } from '../../electron/services/marketSdkClient';
import type { MarketHttpFetch } from '../../electron/services/marketUniverseService';
import { buildTaskKey } from '../../electron/services/marketSyncPolicy';

const CALENDAR = [
  '2026-11-06',
  '2026-11-09',
  '2026-11-10',
  '2026-11-17',
  '2026-11-18',
  '2026-11-19',
  '2026-11-20',
  '2026-11-23',
  '2026-11-24',
];
const LATEST = '2026-11-24';
const BASE_TIME = new Date(2026, 10, 25, 10, 0, 0).getTime();

let db: MarketDatabase;
let service: MarketSyncService | null = null;
let clock = BASE_TIME;

const now = (): number => clock;
const sleep = async (ms: number): Promise<void> => {
  clock += ms;
  await Promise.resolve();
};

const fetchText: MarketHttpFetch = async () => '{}';
const sdk: MarketSdkLike = {
  async getHistoryKline() {
    return [];
  },
  async getAShareCodeList() {
    return [];
  },
  async getTradingCalendar() {
    return CALENDAR;
  },
};

function event(actualResumeDate: string | null = null): SuspensionEventRow {
  return {
    stockCode: '600519',
    suspendDate: '2026-11-10',
    expectedResumeDate: null,
    actualResumeDate,
    reason: '测试停牌',
    source: 'test',
    sourceUpdatedAt: null,
    fetchedAt: 1,
    updatedAt: 1,
  };
}

function suspensionOf(
  events: SuspensionEventRow[],
  dataState: 'ok' | 'stale' | 'unavailable'
): MarketSuspensionService {
  return {
    refresh: vi.fn(async () => ({ success: true })),
    getStatus: () => ({
      latestTradeDate: LATEST,
      suspendedCount: dataState === 'ok' ? 1 : 0,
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

function seed(lastSuccessDate: string): void {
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
  replaceTradingCalendar(db, CALENDAR, 'test', 1);
  insertPendingTasks(db, [{ stockCode: '600519', dataKind: 'raw_daily' }], 1);
  markTaskSuccess(db, buildTaskKey('600519', 'raw_daily'), lastSuccessDate, 1);
}

beforeEach(() => {
  db = openMarketDatabase(':memory:', true);
  clock = BASE_TIME;
});

afterEach(() => {
  service?.stop();
  service = null;
  db.close();
});

describe('同步状态接入停牌覆盖', () => {
  it('缺失首日为停牌首日时不计入真实缺口', async () => {
    seed('2026-11-09');
    service = createMarketSyncService({
      db,
      sdk,
      fetchText,
      suspension: suspensionOf([event()], 'ok'),
      now,
      sleep,
    });

    const status = service.getStatus();
    expect(status.earliestMissingDate).toBeNull();
    expect(status.incrementalTaskCount).toBe(0);
    expect(status.suspensionCoveredTaskCount).toBe(1);
    expect(status.suspensionCoveredEarliestDate).toBe('2026-11-10');
    expect(status.suspensionDataState).toBe('ok');

    const result = await service.incremental();
    expect(result.success).toBe(true);
    expect(service.isRunning()).toBe(false);
  });

  it('缺失早于停牌首日时仍计入真实缺口', () => {
    seed('2026-11-05');
    service = createMarketSyncService({
      db,
      sdk,
      fetchText,
      suspension: suspensionOf([event()], 'ok'),
      now,
      sleep,
    });

    const status = service.getStatus();
    expect(status.earliestMissingDate).toBe('2026-11-06');
    expect(status.incrementalTaskCount).toBe(1);
    expect(status.suspensionCoveredTaskCount).toBe(0);
  });

  it('停复牌数据 stale 时回退到全量口径', () => {
    seed('2026-11-09');
    service = createMarketSyncService({
      db,
      sdk,
      fetchText,
      suspension: suspensionOf([event()], 'stale'),
      now,
      sleep,
    });

    const status = service.getStatus();
    expect(status.earliestMissingDate).toBe('2026-11-10');
    expect(status.incrementalTaskCount).toBe(1);
    expect(status.suspensionCoveredTaskCount).toBe(0);
    expect(status.suspensionDataState).toBe('stale');
  });

  it('复牌后任务重新进入待补，最早缺失取复牌日', () => {
    seed('2026-11-09');
    service = createMarketSyncService({
      db,
      sdk,
      fetchText,
      suspension: suspensionOf([event('2026-11-24')], 'ok'),
      now,
      sleep,
    });

    const status = service.getStatus();
    // 停牌区间 [2026-11-10, 2026-11-24)，复牌日 11-24 仍是真实缺口，但停牌日 11-10 不计入
    expect(status.earliestMissingDate).toBe('2026-11-24');
    expect(status.incrementalTaskCount).toBe(1);
    expect(status.suspensionCoveredTaskCount).toBe(0);
  });
});
