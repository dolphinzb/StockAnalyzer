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
  openMarketDatabase,
  queryMarketRows,
  setMarketMeta,
  type MarketDatabase,
} from '../../electron/marketDatabase';
import { createMarketSyncService, type MarketSyncService } from '../../electron/services/marketDataSyncService';
import {
  buildTaskKey,
} from '../../electron/services/marketSyncPolicy';
import {
  countQualityIssues,
  getTask,
  insertPendingTasks,
  insertQualityIssues,
  listStalledRawDailyTasks,
  markTaskSuccess,
  readDailyRaw,
  replaceAdjustFactors,
  replaceTradingCalendar,
  saveSecurities,
  setTasksPending,
  upsertDailyRaw,
} from '../../electron/services/marketRepository';
import {
  buildEastmoneyKlineUrl,
  parseEastmoneyKlineDates,
  toEastmoneySecid,
  type GapNavigator,
} from '../../electron/services/marketGapNavigator';
import type { MarketKlineItem, MarketSdkLike } from '../../electron/services/marketSdkClient';

/** 稀疏交易日历：覆盖缺口两端与最新交易日 */
const CALENDAR = [
  '2018-08-13',
  '2018-08-14',
  '2018-08-15',
  '2018-08-16',
  '2018-08-17',
  '2018-09-10',
  '2018-12-17',
  '2018-12-18',
  '2018-12-19',
  '2018-12-20',
  '2018-12-21',
  '2018-12-24',
  '2026-11-17',
  '2026-11-18',
  '2026-11-19',
  '2026-11-20',
  '2026-11-23',
  '2026-11-24',
];

/** 假时钟：2026-11-25 10:00（本地） */
const BASE_TIME = new Date(2026, 10, 25, 10, 0, 0).getTime();

let db: MarketDatabase;
let service: MarketSyncService | null = null;

beforeEach(() => {
  db = openMarketDatabase(':memory:', true);
  replaceTradingCalendar(db, CALENDAR, 'test');
});

afterEach(() => {
  service?.stop();
  service = null;
  db.close();
});

/**
 * 模拟搜狐 `hisHq` 的三条实测规则：
 * 1. 起点当天必须有数据，否则返回空；
 * 2. 段内短缺口（不超过 10 个交易日）跳过继续；
 * 3. 长缺口直接截断。
 */
function sohuBars(
  dataDates: ReadonlySet<string>,
  start: string,
  end: string,
  calendar: readonly string[] = CALENDAR
): MarketKlineItem[] {
  if (!dataDates.has(start)) {
    return [];
  }
  const dates: string[] = [];
  let gap = 0;
  for (const day of calendar) {
    if (day < start) {
      continue;
    }
    if (day > end) {
      break;
    }
    if (dataDates.has(day)) {
      dates.push(day);
      gap = 0;
    } else {
      gap += 1;
      if (gap > 10) {
        break;
      }
    }
  }
  return dates.map((date, index) => ({
    date,
    open: 1,
    high: 1,
    low: 1,
    close: 1,
    volume: 100,
    amount: 100,
    amplitude: 0,
    changePercent: 0,
    change: 0,
    turnoverRate: 1 + index * 0.01,
  }));
}

function makeSdk(
  dataDates: ReadonlySet<string>,
  calendar: readonly string[] = CALENDAR
): { sdk: MarketSdkLike; calls: string[] } {
  const calls: string[] = [];
  const sdk: MarketSdkLike = {
    async getHistoryKline(_symbol, options) {
      const start = options.startDate ?? '';
      const end = options.endDate ?? '';
      calls.push(`${start}~${end}`);
      const isoStart = `${start.slice(0, 4)}-${start.slice(4, 6)}-${start.slice(6, 8)}`;
      const isoEnd = `${end.slice(0, 4)}-${end.slice(4, 6)}-${end.slice(6, 8)}`;
      return sohuBars(dataDates, isoStart.slice(0, 10), isoEnd, calendar);
    },
    async getAShareCodeList() {
      return [];
    },
    async getTradingCalendar() {
      return [...calendar];
    },
    async search() {
      return [];
    },
  };
  return { sdk, calls };
}

function seedSecurity(code: string, listDate: string | null = null): void {
  saveSecurities(
    db,
    [
      {
        code,
        exchange: code.startsWith('5') ? 'SH' : 'SZ',
        name: code,
        listDate,
        delistDate: null,
        isActive: true,
        codeSource: 'sse_name',
        fetchedAt: 1,
      },
    ],
    1
  );
}

const fixedNow = (): number => BASE_TIME;

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const startedAt = Date.now();
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('waitFor 超时');
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe('东财日期探针', () => {
  it('secid 与请求参数符合东财接口', () => {
    expect(toEastmoneySecid('510090', 'SH')).toBe('1.510090');
    expect(toEastmoneySecid('160618', 'SZ')).toBe('0.160618');
    const url = new URL(buildEastmoneyKlineUrl({ code: '160618', exchange: 'SZ' }));
    expect(url.searchParams.get('secid')).toBe('0.160618');
    expect(url.searchParams.get('klt')).toBe('101');
    expect(url.searchParams.get('fqt')).toBe('0');
    expect(url.searchParams.get('fields2')).toBe('f51');
  });

  it('解析日期列并升序去重', () => {
    const dates = parseEastmoneyKlineDates(
      JSON.stringify({
        data: { klines: ['2019-01-02,1.1', '2018-12-17,1.0', '2019-01-02,1.2'] },
      })
    );
    expect(dates).toEqual(['2018-12-17', '2019-01-02']);
  });

  it('无数据返回空数组，结构异常返回 null', () => {
    expect(parseEastmoneyKlineDates('{}')).toEqual([]);
    expect(parseEastmoneyKlineDates(JSON.stringify({ data: null }))).toEqual([]);
    expect(parseEastmoneyKlineDates('not-json')).toBeNull();
    expect(parseEastmoneyKlineDates(JSON.stringify({ data: {} }))).toBeNull();
    expect(parseEastmoneyKlineDates('[]')).toBeNull();
  });

  it('网络异常时探针返回 null，不抛出', async () => {
    const { createEastmoneyGapNavigator } = await import('../../electron/services/marketGapNavigator');
    const navigator = createEastmoneyGapNavigator({
      fetchText: async () => {
        throw new Error('模拟网络错误');
      },
    });
    await expect(
      navigator.fetchDates({ code: '160618', exchange: 'SZ' }, '2018-08-14', '2026-11-24')
    ).resolves.toBeNull();
  });
});

describe('缺口续拉', () => {
  it('跨缺口续拉到最新交易日，追加区间不重叠', async () => {
    seedSecurity('160618', '2014-12-25');
    insertPendingTasks(db, [{ stockCode: '160618', dataKind: 'raw_daily' }], 1);

    const dataDates = new Set([
      '2018-08-13',
      '2018-12-17',
      '2018-12-18',
      '2018-12-19',
      '2026-11-17',
      '2026-11-18',
      '2026-11-19',
      '2026-11-20',
      '2026-11-23',
      '2026-11-24',
    ]);
    const { sdk, calls } = makeSdk(dataDates);
    const navigator: GapNavigator = {
      fetchDates: async (_target, start, end) =>
        Array.from(dataDates).filter(date => date >= start && date <= end).sort(),
    };

    service = createMarketSyncService({
      db,
      sdk,
      navigator,
      fetchText: async () => '',
      now: fixedNow,
      sleep: async () => undefined,
    });
    await service.start();
    await waitFor(() => !service?.isRunning());

    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.status).toBe('success');
    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');

    const raw = readDailyRaw(db, '160618');
    expect(raw.map(row => row.tradeDate)).toEqual([...dataDates].sort());
    // 每次请求的起点都落在「有数据的交易日」，且与已写入区间不重叠
    expect(calls[0]).toBe('19900101~20261124');
    expect(calls.every(call => !call.startsWith('20180814'))).toBe(true);
  });

  it('探针日搜狐为空时指针推进，并记录为数据源缺失', async () => {
    seedSecurity('160618', '2014-12-25');
    insertPendingTasks(db, [{ stockCode: '160618', dataKind: 'raw_daily' }], 1);

    const sohuDates = new Set(['2018-08-13', '2018-12-17', '2026-11-24']);
    const navigatorDates = ['2018-09-10', '2018-12-17', '2026-11-24'];
    const { sdk } = makeSdk(sohuDates);
    const navigator: GapNavigator = {
      fetchDates: async (_target, start, end) =>
        navigatorDates.filter(date => date >= start && date <= end),
    };

    service = createMarketSyncService({
      db,
      sdk,
      navigator,
      fetchText: async () => '',
      now: fixedNow,
      sleep: async () => undefined,
    });
    await service.start();
    await waitFor(() => !service?.isRunning());

    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
    const rows = queryMarketRows(
      "SELECT detail FROM data_quality_issues WHERE stock_code = '160618' AND trade_date = '2018-09-10'",
      [],
      db
    );
    expect(rows).toHaveLength(1);
    expect(String(rows[0][0])).toContain('数据源缺失');
  });

  it('探针不可用时降级逐日探测，空日记录为缺口', async () => {
    seedSecurity('160618', '2014-12-25');
    insertPendingTasks(db, [{ stockCode: '160618', dataKind: 'raw_daily' }], 1);

    const sohuDates = new Set(['2018-08-13', '2018-12-17', '2026-11-24']);
    const { sdk } = makeSdk(sohuDates);
    const navigator: GapNavigator = {
      fetchDates: async () => null,
    };

    service = createMarketSyncService({
      db,
      sdk,
      navigator,
      fetchText: async () => '',
      now: fixedNow,
      sleep: async () => undefined,
    });
    await service.start();
    await waitFor(() => !service?.isRunning());

    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
    expect(countQualityIssues(db, 'gap')).toBeGreaterThan(0);
    const rows = queryMarketRows(
      "SELECT detail FROM data_quality_issues WHERE stock_code = '160618' AND trade_date = '2018-08-14'",
      [],
      db
    );
    expect(rows).toHaveLength(1);
    expect(String(rows[0][0])).toContain('数据源缺失');
  });

  it('探针可用但无更多数据时不再续拉，断点推进到终点并记两源均无', async () => {
    seedSecurity('160618', '2014-12-25');
    insertPendingTasks(db, [{ stockCode: '160618', dataKind: 'raw_daily' }], 1);

    // 只有前一交易日有数据，最大交易日缺失
    const sohuDates = new Set(['2026-11-23']);
    const { sdk } = makeSdk(sohuDates);
    const navigator: GapNavigator = {
      fetchDates: async (_target, start, end) =>
        Array.from(sohuDates).filter(date => date >= start && date <= end),
    };

    service = createMarketSyncService({
      db,
      sdk,
      navigator,
      fetchText: async () => '',
      now: fixedNow,
      sleep: async () => undefined,
    });
    await service.start();
    await waitFor(() => !service?.isRunning());

    // 探针确认没有更多数据 → 断点推进到终点，避免每次重跑重复探测
    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.status).toBe('success');
    const rows = queryMarketRows(
      "SELECT detail FROM data_quality_issues WHERE stock_code = '160618' AND trade_date = '2026-11-24'",
      [],
      db
    );
    expect(rows).toHaveLength(1);
    expect(String(rows[0][0])).toContain('两源均无');
  });

  it('17:00 前当天行情尚未发布时不发单日请求、不记缺口、不推进断点', async () => {
    replaceTradingCalendar(db, [...CALENDAR, '2026-11-25'], 'test');
    seedSecurity('160618', '2014-12-25');
    upsertDailyRaw(
      db,
      '160618',
      [
        {
          tradeDate: '2026-11-24',
          open: 1,
          high: 1,
          low: 1,
          close: 1,
          volume: 1,
          amount: 1,
          turnoverRate: 0,
        },
      ],
      'test'
    );
    replaceAdjustFactors(db, '160618', [{ tradeDate: '2026-11-24', qfqFactor: 1, hfqFactor: 1 }]);
    insertPendingTasks(db, [{ stockCode: '160618', dataKind: 'raw_daily' }], 1);
    markTaskSuccess(db, buildTaskKey('160618', 'raw_daily'), '2026-11-24', 1);
    setMarketMeta({ sync_mode: 'incremental' }, db);
    setTasksPending(db, [buildTaskKey('160618', 'raw_daily')], 1);

    const { sdk, calls } = makeSdk(new Set(['2026-11-24']));
    service = createMarketSyncService({
      db,
      sdk,
      navigator: { fetchDates: async () => [] },
      fetchText: async () => '',
      now: fixedNow,
      sleep: async () => undefined,
    });
    await service.start();
    await waitFor(() => !service?.isRunning());

    // 17:00 前游标顶到「今天」时直接结束续拉，不再请求 2026-11-25 单日窗口
    expect(calls).not.toContain('20261125~20261125');
    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.status).toBe('success');
    expect(countQualityIssues(db, 'gap')).toBe(0);
  });

  it('17:00 后当天行情尚未发布时仍发起单日请求', async () => {
    replaceTradingCalendar(db, [...CALENDAR, '2026-11-25'], 'test');
    seedSecurity('160618', '2014-12-25');
    upsertDailyRaw(
      db,
      '160618',
      [
        {
          tradeDate: '2026-11-24',
          open: 1,
          high: 1,
          low: 1,
          close: 1,
          volume: 1,
          amount: 1,
          turnoverRate: 0,
        },
      ],
      'test'
    );
    replaceAdjustFactors(db, '160618', [{ tradeDate: '2026-11-24', qfqFactor: 1, hfqFactor: 1 }]);
    insertPendingTasks(db, [{ stockCode: '160618', dataKind: 'raw_daily' }], 1);
    markTaskSuccess(db, buildTaskKey('160618', 'raw_daily'), '2026-11-24', 1);
    setMarketMeta({ sync_mode: 'incremental' }, db);
    setTasksPending(db, [buildTaskKey('160618', 'raw_daily')], 1);

    const { sdk, calls } = makeSdk(new Set(['2026-11-24']));
    const eveningNow = new Date(2026, 10, 25, 18, 0, 0).getTime();
    service = createMarketSyncService({
      db,
      sdk,
      navigator: { fetchDates: async () => [] },
      fetchText: async () => '',
      now: () => eveningNow,
      sleep: async () => undefined,
    });
    await service.start();
    await waitFor(() => !service?.isRunning());

    expect(calls).toContain('20261125~20261125');
    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.status).toBe('success');
    expect(countQualityIssues(db, 'gap')).toBe(0);
  });

  it('历史交易日起点与最新交易日重合仍发起一次单日请求', async () => {
    seedSecurity('160618', '2014-12-25');
    upsertDailyRaw(
      db,
      '160618',
      [
        {
          tradeDate: '2026-11-23',
          open: 1,
          high: 1,
          low: 1,
          close: 1,
          volume: 1,
          amount: 1,
          turnoverRate: 0,
        },
      ],
      'test'
    );
    replaceAdjustFactors(db, '160618', [{ tradeDate: '2026-11-23', qfqFactor: 1, hfqFactor: 1 }]);
    insertPendingTasks(db, [{ stockCode: '160618', dataKind: 'raw_daily' }], 1);
    markTaskSuccess(db, buildTaskKey('160618', 'raw_daily'), '2026-11-23', 1);
    setMarketMeta({ sync_mode: 'incremental' }, db);
    setTasksPending(db, [buildTaskKey('160618', 'raw_daily')], 1);

    const { sdk, calls } = makeSdk(new Set(['2026-11-23']));
    service = createMarketSyncService({
      db,
      sdk,
      navigator: { fetchDates: async () => [] },
      fetchText: async () => '',
      now: fixedNow,
      sleep: async () => undefined,
    });
    await service.start();
    await waitFor(() => !service?.isRunning());

    // 最新交易日 11-24 是历史日（今天是 11-25），17:00 前保护不触发
    expect(calls).toContain('20261124~20261124');
    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-24');
  });

  it('当天数据已发布时 17:00 后正常推进断点', async () => {
    replaceTradingCalendar(db, [...CALENDAR, '2026-11-25'], 'test');
    seedSecurity('160618', '2014-12-25');
    upsertDailyRaw(
      db,
      '160618',
      [
        {
          tradeDate: '2026-11-24',
          open: 1,
          high: 1,
          low: 1,
          close: 1,
          volume: 1,
          amount: 1,
          turnoverRate: 0,
        },
      ],
      'test'
    );
    replaceAdjustFactors(db, '160618', [{ tradeDate: '2026-11-24', qfqFactor: 1, hfqFactor: 1 }]);
    insertPendingTasks(db, [{ stockCode: '160618', dataKind: 'raw_daily' }], 1);
    markTaskSuccess(db, buildTaskKey('160618', 'raw_daily'), '2026-11-24', 1);
    setMarketMeta({ sync_mode: 'incremental' }, db);
    setTasksPending(db, [buildTaskKey('160618', 'raw_daily')], 1);

    const { sdk, calls } = makeSdk(
      new Set(['2026-11-24', '2026-11-25']),
      [...CALENDAR, '2026-11-25']
    );
    const eveningNow = new Date(2026, 10, 25, 18, 0, 0).getTime();
    service = createMarketSyncService({
      db,
      sdk,
      navigator: { fetchDates: async () => [] },
      fetchText: async () => '',
      now: () => eveningNow,
      sleep: async () => undefined,
    });
    await service.start();
    await waitFor(() => !service?.isRunning());

    expect(calls).toContain('20261124~20261125');
    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.lastSuccessDate).toBe('2026-11-25');
  });
});

describe('缺口记录幂等', () => {
  it('同一证券同一交易日重复写入只保留一行', () => {
    insertQualityIssues(db, [
      { stockCode: '510090', tradeDate: '2018-09-10', issueType: 'gap', detail: '第一次' },
    ]);
    insertQualityIssues(db, [
      { stockCode: '510090', tradeDate: '2018-09-10', issueType: 'gap', detail: '第二次' },
    ]);
    const rows = queryMarketRows(
      "SELECT detail FROM data_quality_issues WHERE stock_code = '510090' AND trade_date = '2018-09-10'",
      [],
      db
    );
    expect(rows).toHaveLength(1);
    expect(String(rows[0][0])).toBe('第二次');
  });
});

describe('断点停滞自愈', () => {
  it('识别断点停滞任务并重置为待补，数据不变', async () => {
    seedSecurity('160618', '2014-12-25');
    upsertDailyRaw(
      db,
      '160618',
      [
        {
          tradeDate: '2017-01-03',
          open: 1,
          high: 1,
          low: 1,
          close: 1,
          volume: 1,
          amount: 1,
          turnoverRate: 0,
        },
      ],
      'test'
    );
    insertPendingTasks(db, [{ stockCode: '160618', dataKind: 'raw_daily' }], 1);
    markTaskSuccess(db, buildTaskKey('160618', 'raw_daily'), '2017-01-03', 1);
    // 因子完整，避免「因子不完整」的启动迁移干扰本用例
    replaceAdjustFactors(db, '160618', [{ tradeDate: '2017-01-03', qfqFactor: 1, hfqFactor: 1 }]);

    expect(listStalledRawDailyTasks(db, '2026-11-17').map(row => row.stockCode)).toEqual([
      '160618',
    ]);

    const { sdk } = makeSdk(new Set(['2018-08-13', '2026-11-24']));
    service = createMarketSyncService({
      db,
      sdk,
      navigator: { fetchDates: async () => [] },
      fetchText: async () => '',
      now: fixedNow,
      sleep: async () => undefined,
    });

    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.status).toBe('pending');
    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.lastSuccessDate).toBe('2017-01-03');
    expect(readDailyRaw(db, '160618')).toHaveLength(1);
  });

  it('已追平的任务保持 success', async () => {
    seedSecurity('160618', '2014-12-25');
    upsertDailyRaw(
      db,
      '160618',
      [
        {
          tradeDate: '2026-11-24',
          open: 1,
          high: 1,
          low: 1,
          close: 1,
          volume: 1,
          amount: 1,
          turnoverRate: 0,
        },
      ],
      'test'
    );
    insertPendingTasks(db, [{ stockCode: '160618', dataKind: 'raw_daily' }], 1);
    markTaskSuccess(db, buildTaskKey('160618', 'raw_daily'), '2026-11-24', 1);
    replaceAdjustFactors(db, '160618', [{ tradeDate: '2026-11-24', qfqFactor: 1, hfqFactor: 1 }]);

    const { sdk } = makeSdk(new Set(['2026-11-24']));
    service = createMarketSyncService({
      db,
      sdk,
      navigator: { fetchDates: async () => [] },
      fetchText: async () => '',
      now: fixedNow,
      sleep: async () => undefined,
    });

    expect(getTask(db, buildTaskKey('160618', 'raw_daily'))?.status).toBe('success');
  });
});
