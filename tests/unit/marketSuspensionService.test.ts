import { readFileSync } from 'node:fs';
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
  closeSuspensionEventsForBars,
  getSuspensionMeta,
  insertPendingTasks,
  listSuspensionEvents,
  markTaskSuccess,
  replaceTradingCalendar,
  saveSecurities,
  summarizeIncrementalTasks,
  upsertSuspensionEvents,
} from '../../electron/services/marketRepository';
import {
  createMarketSuspensionService,
  isSuspendedOn,
} from '../../electron/services/marketSuspensionService';
import type {
  SuspensionEventInput,
  SuspensionProvider,
} from '../../electron/services/marketSuspensionProvider';
import { parseEastmoneySuspensionPage } from '../../electron/services/marketSuspensionProvider';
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
let clock = BASE_TIME;

const now = (): number => clock;
const sleep = async (ms: number): Promise<void> => {
  clock += ms;
  await Promise.resolve();
};

function seedDb(): void {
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
    ],
    1
  );
  replaceTradingCalendar(db, CALENDAR, 'test', 1);
  insertPendingTasks(
    db,
    [
      { stockCode: '600519', dataKind: 'raw_daily' },
      { stockCode: '000001', dataKind: 'raw_daily' },
    ],
    1
  );
  markTaskSuccess(db, buildTaskKey('600519', 'raw_daily'), '2026-11-09', 1);
  markTaskSuccess(db, buildTaskKey('000001', 'raw_daily'), '2026-11-19', 1);
}

function event(
  code: string,
  suspendDate: string,
  actualResumeDate: string | null = null
): SuspensionEventInput {
  return {
    code,
    suspendDate,
    expectedResumeDate: null,
    actualResumeDate,
    reason: '测试停牌',
    sourceUpdatedAt: null,
  };
}

function providerWith(
  handler: (date: string) => SuspensionEventInput[],
  mode: SuspensionProvider['snapshotMode'] = 'snapshot'
): SuspensionProvider {
  return {
    id: 'fake',
    snapshotMode: mode,
    async fetchByDate(date: string) {
      return { events: handler(date), complete: true };
    },
  };
}

beforeEach(() => {
  db = openMarketDatabase(':memory:', true);
  clock = BASE_TIME;
  seedDb();
});

afterEach(() => {
  db.close();
});

describe('停复牌刷新与当日状态', () => {
  it('首次回补最近交易日并计算停牌/复牌清单', async () => {
    const calls: string[] = [];
    const service = createMarketSuspensionService({
      db,
      provider: providerWith(date => {
        calls.push(date);
        if (date === '2026-11-24') {
          return [event('600519', '2026-11-10'), event('000001', '2026-11-20', '2026-11-24')];
        }
        return [event('600519', '2026-11-10'), event('000001', '2026-11-20')];
      }),
      now,
      sleep,
    });

    const result = await service.refresh(LATEST);
    expect(result.success).toBe(true);
    expect(calls).toEqual(CALENDAR);
    expect(getSuspensionMeta(db).syncedThrough).toBe(LATEST);

    const status = service.getStatus(LATEST);
    expect(status.dataState).toBe('ok');
    expect(status.latestTradeDate).toBe(LATEST);
    expect(status.suspendedCount).toBe(1);
    expect(status.resumedCount).toBe(1);
    expect(status.suspended[0].stockCode).toBe('600519');
    expect(status.resumed[0].stockCode).toBe('000001');
    expect(status.updatedAt).not.toBeNull();
  });

  it('只有停牌覆盖任务时汇总为 0 个真实缺口', async () => {
    const service = createMarketSuspensionService({
      db,
      provider: providerWith(() => [event('600519', '2026-11-10')]),
      now,
      sleep,
    });
    await service.refresh(LATEST);

    const events = listSuspensionEvents(db);
    const summary = summarizeIncrementalTasks(db, LATEST, {
      calendar: CALENDAR,
      suspensionEvents: events,
      suspensionDataState: 'ok',
    });
    expect(summary.activeTaskCount).toBe(2);
    expect(summary.suspensionCoveredTaskCount).toBe(1);
    expect(summary.suspensionCoveredEarliestDate).toBe('2026-11-10');
    expect(summary.behindCount).toBe(1);
    expect(summary.earliestLastSuccess).toBe('2026-11-19');
  });

  it('真实响应中的已复牌记录按明确截止时间关闭区间，未来停牌不入表', async () => {
    const fixtureText = readFileSync(
      new URL('../fixtures/eastmoney-tfp-2026-11-24.json', import.meta.url),
      'utf-8'
    );
    const parsed = parseEastmoneySuspensionPage(fixtureText, LATEST);
    const service = createMarketSuspensionService({
      db,
      provider: providerWith(() => parsed.events),
      now,
      sleep,
    });
    await service.refresh(LATEST);

    const stored = listSuspensionEvents(db);
    const yinglite = stored.find(item => item.stockCode === '000635');
    expect(yinglite?.suspendDate).toBe('2026-11-13');
    expect(yinglite?.actualResumeDate).toBe('2026-11-24');
    expect(stored.some(item => item.stockCode === '603213')).toBe(false);
  });

  it('停牌截止时间按下一交易日转换为实际复牌日', async () => {
    const service = createMarketSuspensionService({
      db,
      provider: providerWith(() => [
        {
          ...event('600519', '2026-11-10'),
          expectedResumeDate: '2026-11-23',
          lastSuspendedDate: '2026-11-20',
        },
      ]),
      now,
      sleep,
    });
    await service.refresh(LATEST);

    const events = listSuspensionEvents(db);
    expect(events[0].actualResumeDate).toBe('2026-11-23');
    expect(service.getStatus(LATEST).suspendedCount).toBe(0);
  });

  it('最新快照缺席时关闭事件，复牌清单出现', async () => {
    let latestEvents: SuspensionEventInput[] = [event('600519', '2026-11-10')];
    const service = createMarketSuspensionService({
      db,
      provider: providerWith(() => latestEvents),
      now,
      sleep,
    });
    await service.refresh(LATEST);
    expect(service.getStatus(LATEST).suspendedCount).toBe(1);

    latestEvents = [];
    const second = await service.refresh(LATEST);
    expect(second.success).toBe(true);
    const status = service.getStatus(LATEST);
    expect(status.suspendedCount).toBe(0);
    expect(status.resumedCount).toBe(1);
    expect(status.resumed[0].stockCode).toBe('600519');
  });

  it('incremental 模式不因快照缺席关闭事件', async () => {
    let latestEvents: SuspensionEventInput[] = [event('600519', '2026-11-10')];
    const service = createMarketSuspensionService({
      db,
      provider: providerWith(() => latestEvents, 'incremental'),
      now,
      sleep,
    });
    await service.refresh(LATEST);
    latestEvents = [];
    await service.refresh(LATEST);

    const open = listSuspensionEvents(db, { openOnly: true });
    expect(open.some(item => item.stockCode === '600519')).toBe(true);
  });

  it('刷新失败保留旧事件并标记 stale', async () => {
    let shouldFail = false;
    const service = createMarketSuspensionService({
      db,
      provider: {
        id: 'fake',
        snapshotMode: 'snapshot',
        async fetchByDate() {
          if (shouldFail) {
            throw new Error('network down');
          }
          return { events: [event('600519', '2026-11-10')], complete: true };
        },
      },
      now,
      sleep,
    });
    await service.refresh(LATEST);
    shouldFail = true;
    const result = await service.refresh(LATEST);
    expect(result.success).toBe(false);
    expect(service.getStatus(LATEST).dataState).toBe('stale');
    expect(listSuspensionEvents(db).some(item => item.stockCode === '600519')).toBe(true);
  });

  it('刷新请求 single-flight', async () => {
    let resolveFirst: ((value: { events: SuspensionEventInput[]; complete: boolean }) => void) | null =
      null;
    const pending = new Promise<{ events: SuspensionEventInput[]; complete: boolean }>(resolve => {
      resolveFirst = resolve;
    });
    let calls = 0;
    const service = createMarketSuspensionService({
      db,
      provider: {
        id: 'fake',
        snapshotMode: 'snapshot',
        async fetchByDate() {
          calls += 1;
          return pending;
        },
      },
      now,
      sleep,
    });

    const first = service.refresh(LATEST);
    const second = service.refresh(LATEST);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls).toBe(1);
    resolveFirst?.({ events: [], complete: true });
    await Promise.all([first, second]);
    expect(calls).toBe(CALENDAR.length);
  });
});

describe('停牌事件辅助判定', () => {
  it('半开区间判断复牌日当天不再停牌', () => {
    const row = {
      stockCode: '600519',
      suspendDate: '2026-11-10',
      expectedResumeDate: null,
      actualResumeDate: '2026-11-24',
      reason: null,
      source: 'test',
      sourceUpdatedAt: null,
      fetchedAt: 1,
      updatedAt: 1,
    };
    expect(isSuspendedOn(row, '2026-11-23')).toBe(true);
    expect(isSuspendedOn(row, '2026-11-24')).toBe(false);
  });

  it('复牌后首根日线关闭未关闭事件，且不受更早历史 bar 干扰', () => {
    upsertSuspensionEvents(db, [event('600519', '2026-11-10')], 'test', 1);
    const closed = closeSuspensionEventsForBars(
      db,
      '600519',
      ['2026-10-01', '2026-11-20', '2026-11-23'],
      1
    );
    expect(closed).toBe(1);
    expect(listSuspensionEvents(db, { openOnly: true })).toHaveLength(0);
    expect(listSuspensionEvents(db)[0].actualResumeDate).toBe('2026-11-20');
  });

  it('重复 upsert 幂等且更新预计复牌/原因，不重新打开已关闭事件', () => {
    upsertSuspensionEvents(
      db,
      [{ ...event('600519', '2026-11-10', '2026-11-20'), expectedResumeDate: '2026-11-20' }],
      'test',
      1
    );
    upsertSuspensionEvents(
      db,
      [
        {
          ...event('600519', '2026-11-10'),
          expectedResumeDate: '2026-11-21',
          reason: '更新原因',
        },
      ],
      'test',
      2
    );

    const events = listSuspensionEvents(db);
    expect(events).toHaveLength(1);
    expect(events[0].expectedResumeDate).toBe('2026-11-21');
    expect(events[0].reason).toBe('更新原因');
    expect(events[0].actualResumeDate).toBe('2026-11-20');
  });

  it('非法停牌日期拒绝写入', () => {
    expect(() =>
      upsertSuspensionEvents(db, [event('600519', '2026-02-30')], 'test', 1)
    ).toThrow();
  });
});
