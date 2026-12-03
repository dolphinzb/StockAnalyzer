import { describe, expect, it } from 'vitest';
import {
  SUSPENSION_BOOTSTRAP_TRADING_DAYS,
  buildSuspensionIntervals,
  classifyIncrementalTasks,
  firstUncoveredTradingDay,
  isTailCovered,
  resolveRefreshDates,
} from '../../electron/services/marketSuspensionPolicy';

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

describe('停牌区间合并', () => {
  it('相邻事件合并，开区间吞掉后续区间', () => {
    const merged = buildSuspensionIntervals([
      { stockCode: '600519', suspendDate: '2026-11-10', actualResumeDate: '2026-11-20' },
      { stockCode: '600519', suspendDate: '2026-11-20', actualResumeDate: null },
    ]);
    expect(merged.get('600519')).toEqual([{ start: '2026-11-10', end: null }]);
  });

  it('不同股票分别合并', () => {
    const merged = buildSuspensionIntervals([
      { stockCode: '600519', suspendDate: '2026-11-10', actualResumeDate: '2026-11-12' },
      { stockCode: '000001', suspendDate: '2026-11-11', actualResumeDate: null },
    ]);
    expect(merged.get('600519')).toEqual([{ start: '2026-11-10', end: '2026-11-12' }]);
    expect(merged.get('000001')).toEqual([{ start: '2026-11-11', end: null }]);
  });

  it('复牌日早于停牌日的事件被忽略', () => {
    const merged = buildSuspensionIntervals([
      { stockCode: '600519', suspendDate: '2026-11-10', actualResumeDate: '2026-11-09' },
    ]);
    expect(merged.has('600519')).toBe(false);
  });
});

describe('缺失尾部覆盖判定', () => {
  const intervals = [{ start: '2026-11-10', end: null as string | null }];

  it('缺失首日恰为停牌首日时覆盖整个尾部', () => {
    expect(isTailCovered(intervals, '2026-11-10', '2026-11-24')).toBe(true);
  });

  it('缺失早于停牌首日时不覆盖', () => {
    expect(isTailCovered(intervals, '2026-11-06', '2026-11-24')).toBe(false);
  });

  it('停牌结束后的交易日不被覆盖', () => {
    expect(
      isTailCovered([{ start: '2026-11-10', end: '2026-11-20' }], '2026-11-10', '2026-11-24')
    ).toBe(false);
  });

  it('多段相邻区间可以覆盖完整尾部', () => {
    expect(
      isTailCovered(
        [
          { start: '2026-11-10', end: '2026-11-20' },
          { start: '2026-11-20', end: null },
        ],
        '2026-11-10',
        '2026-11-24'
      )
    ).toBe(true);
  });
});

describe('增量任务缺失分类', () => {
  it('缺失首日恰为停牌首日时标记 suspension_covered', () => {
    const [task] = classifyIncrementalTasks(
      [
        {
          taskKey: '600519:raw_daily',
          stockCode: '600519',
          dataKind: 'raw_daily',
          lastSuccessDate: '2026-11-09',
          status: 'success',
        },
      ],
      CALENDAR,
      '2026-11-24',
      [{ stockCode: '600519', suspendDate: '2026-11-10', actualResumeDate: null }],
      'ok'
    );
    expect(task.firstMissingDate).toBe('2026-11-10');
    expect(task.suspensionCovered).toBe(true);
  });

  it('缺失早于停牌首日时仍为真实缺口', () => {
    const [task] = classifyIncrementalTasks(
      [
        {
          taskKey: '600519:raw_daily',
          stockCode: '600519',
          dataKind: 'raw_daily',
          lastSuccessDate: '2026-11-05',
          status: 'success',
        },
      ],
      CALENDAR,
      '2026-11-24',
      [{ stockCode: '600519', suspendDate: '2026-11-10', actualResumeDate: null }],
      'ok'
    );
    expect(task.firstMissingDate).toBe('2026-11-06');
    expect(task.suspensionCovered).toBe(false);
  });

  it('停牌期间夹带未覆盖交易日时仍为真实缺口', () => {
    const [task] = classifyIncrementalTasks(
      [
        {
          taskKey: '600519:raw_daily',
          stockCode: '600519',
          dataKind: 'raw_daily',
          lastSuccessDate: '2026-11-09',
          status: 'success',
        },
      ],
      CALENDAR,
      '2026-11-24',
      [{ stockCode: '600519', suspendDate: '2026-11-10', actualResumeDate: '2026-11-20' }],
      'ok'
    );
    expect(task.suspensionCovered).toBe(false);
  });

  it('停复牌数据不是 ok 时不排除任何任务', () => {
    const [task] = classifyIncrementalTasks(
      [
        {
          taskKey: '600519:raw_daily',
          stockCode: '600519',
          dataKind: 'raw_daily',
          lastSuccessDate: '2026-11-09',
          status: 'success',
        },
      ],
      CALENDAR,
      '2026-11-24',
      [{ stockCode: '600519', suspendDate: '2026-11-10', actualResumeDate: null }],
      'stale'
    );
    expect(task.suspensionCovered).toBe(false);
  });

  it('已经追平的任务没有缺失首日', () => {
    const [task] = classifyIncrementalTasks(
      [
        {
          taskKey: '600519:raw_daily',
          stockCode: '600519',
          dataKind: 'raw_daily',
          lastSuccessDate: '2026-11-24',
          status: 'success',
        },
      ],
      CALENDAR,
      '2026-11-24',
      [],
      'ok'
    );
    expect(task.firstMissingDate).toBeNull();
    expect(task.suspensionCovered).toBe(false);
  });
});

describe('有效缺失首日', () => {
  const calendar = [
    '2026-11-02',
    '2026-11-03',
    '2026-11-04',
    '2026-11-05',
    '2026-11-06',
    '2026-11-09',
    '2026-11-10',
    '2026-11-24',
  ];

  it('没有停牌区间时返回原始缺失首日', () => {
    expect(firstUncoveredTradingDay(calendar, [], '2026-11-02', '2026-11-24')).toBe('2026-11-02');
  });

  it('跳过停牌日，返回复牌日', () => {
    expect(
      firstUncoveredTradingDay(
        calendar,
        [{ start: '2026-11-02', end: '2026-11-05' }],
        '2026-11-02',
        '2026-11-24'
      )
    ).toBe('2026-11-05');
  });

  it('全部被覆盖时返回 null', () => {
    expect(
      firstUncoveredTradingDay(
        calendar,
        [{ start: '2026-11-02', end: null }],
        '2026-11-02',
        '2026-11-24'
      )
    ).toBeNull();
  });

  it('复牌日等于最新交易日时有效缺失首日为当天', () => {
    const [task] = classifyIncrementalTasks(
      [
        {
          taskKey: '000698:raw_daily',
          stockCode: '000698',
          dataKind: 'raw_daily',
          lastSuccessDate: '2026-12-01',
          status: 'success',
        },
      ],
      ['2026-12-01', '2026-12-02', '2026-12-03'],
      '2026-12-03',
      [{ stockCode: '000698', suspendDate: '2026-12-02', actualResumeDate: '2026-12-03' }],
      'ok'
    );
    expect(task.firstMissingDate).toBe('2026-12-02');
    expect(task.suspensionCovered).toBe(false);
    expect(task.effectiveFirstMissingDate).toBe('2026-12-03');
  });

  it('长期停牌后复牌时有效缺失首日为复牌日', () => {
    const [task] = classifyIncrementalTasks(
      [
        {
          taskKey: '002717:raw_daily',
          stockCode: '002717',
          dataKind: 'raw_daily',
          lastSuccessDate: '2026-10-12',
          status: 'success',
        },
      ],
      ['2026-10-12', '2026-10-13', '2026-12-03', '2026-12-04'],
      '2026-12-04',
      [{ stockCode: '002717', suspendDate: '2026-10-13', actualResumeDate: '2026-12-04' }],
      'ok'
    );
    expect(task.firstMissingDate).toBe('2026-10-13');
    expect(task.suspensionCovered).toBe(false);
    expect(task.effectiveFirstMissingDate).toBe('2026-12-04');
  });

  it('两段停牌之间夹带未覆盖交易日时取该交易日', () => {
    const [task] = classifyIncrementalTasks(
      [
        {
          taskKey: '600519:raw_daily',
          stockCode: '600519',
          dataKind: 'raw_daily',
          lastSuccessDate: '2026-10-30',
          status: 'success',
        },
      ],
      calendar,
      '2026-11-24',
      [
        { stockCode: '600519', suspendDate: '2026-11-02', actualResumeDate: '2026-11-06' },
        { stockCode: '600519', suspendDate: '2026-11-10', actualResumeDate: null },
      ],
      'ok'
    );
    expect(task.suspensionCovered).toBe(false);
    expect(task.effectiveFirstMissingDate).toBe('2026-11-06');
  });

  it('停牌覆盖任务不产生有效缺失首日', () => {
    const [task] = classifyIncrementalTasks(
      [
        {
          taskKey: '600519:raw_daily',
          stockCode: '600519',
          dataKind: 'raw_daily',
          lastSuccessDate: '2026-11-09',
          status: 'success',
        },
      ],
      calendar,
      '2026-11-24',
      [{ stockCode: '600519', suspendDate: '2026-11-10', actualResumeDate: null }],
      'ok'
    );
    expect(task.suspensionCovered).toBe(true);
    expect(task.effectiveFirstMissingDate).toBeNull();
  });

  it('停复牌数据非 ok 时退化为原始缺失首日', () => {
    const [task] = classifyIncrementalTasks(
      [
        {
          taskKey: '600519:raw_daily',
          stockCode: '600519',
          dataKind: 'raw_daily',
          lastSuccessDate: '2026-11-09',
          status: 'success',
        },
      ],
      calendar,
      '2026-11-24',
      [{ stockCode: '600519', suspendDate: '2026-11-10', actualResumeDate: null }],
      'stale'
    );
    expect(task.suspensionCovered).toBe(false);
    expect(task.effectiveFirstMissingDate).toBe('2026-11-10');
  });
});

describe('刷新日期窗口', () => {
  it('首次回补最近 30 个交易日', () => {
    const calendar = Array.from({ length: 40 }, (_, index) =>
      new Date(Date.UTC(2026, 8, 1 + index)).toISOString().slice(0, 10)
    );
    const dates = resolveRefreshDates(calendar, calendar[39], null);
    expect(dates).toHaveLength(SUSPENSION_BOOTSTRAP_TRADING_DAYS);
    expect(dates[dates.length - 1]).toBe(calendar[39]);
  });

  it('后续只补游标之后的交易日', () => {
    expect(resolveRefreshDates(CALENDAR, '2026-11-24', '2026-11-20')).toEqual([
      '2026-11-23',
      '2026-11-24',
    ]);
  });

  it('已是最新交易日时仍重取最新日', () => {
    expect(resolveRefreshDates(CALENDAR, '2026-11-24', '2026-11-24')).toEqual(['2026-11-24']);
  });

  it('超过最大窗口时保留最近的日期', () => {
    const dates = resolveRefreshDates(CALENDAR, '2026-11-24', '2026-11-01', 30, 2);
    expect(dates).toEqual(['2026-11-23', '2026-11-24']);
  });
});
