/**
 * 停复牌策略原语：事件归一化后的区间、缺失尾部覆盖判定与刷新窗口计算。
 *
 * 本模块只做纯函数计算，不访问数据库/网络，便于单测覆盖边界条件。
 */

import type { SuspensionDataState } from '../../shared/types';
import type { MarketDataKind } from './marketSyncPolicy';
import { previousTradingDay } from './marketSyncPolicy';

/** 停复牌内置数据源标识 */
export const SUSPENSION_SOURCE = 'eastmoney_tfp';
/** 首次启用时回补的交易日数量 */
export const SUSPENSION_BOOTSTRAP_TRADING_DAYS = 30;
/** 单次刷新最多处理的交易日数量，避免异常游标导致无界请求 */
export const SUSPENSION_MAX_REFRESH_TRADING_DAYS = 400;

/** 停牌区间（半开区间 [start, end)） */
export interface SuspensionInterval {
  start: string;
  /** null 表示区间仍打开 */
  end: string | null;
}

/** 参与区间合并的最小事件字段 */
export interface SuspensionIntervalSource {
  stockCode: string;
  suspendDate: string;
  actualResumeDate: string | null;
}

/** 参与缺失分类的最小任务字段 */
export interface IncrementalTaskLike {
  taskKey: string;
  stockCode: string | null;
  dataKind: MarketDataKind;
  lastSuccessDate: string | null;
  status: string;
}

/** 单个任务的缺失分类 */
export interface ClassifiedIncrementalTask {
  taskKey: string;
  stockCode: string | null;
  dataKind: MarketDataKind;
  lastSuccessDate: string | null;
  /** last_success_date 的下一个交易日；无缺失时为 null。用于下载起点与写入范围，不用于展示 */
  firstMissingDate: string | null;
  /**
   * 有效缺失首日：从 firstMissingDate 起跳过已确认停牌覆盖的交易日后的首个交易日。
   * 仅用于缺失统计与页面展示；无缺失、停牌覆盖时为 null。
   */
  effectiveFirstMissingDate: string | null;
  /** 缺失尾部是否全部被已确认停牌区间覆盖 */
  suspensionCovered: boolean;
}

/**
 * 把事件按股票合并为有序、无重叠的停牌区间。
 * 只有 actual_resume_date 为空或晚于 suspend_date 的事件才参与合并。
 */
export function buildSuspensionIntervals(
  events: readonly SuspensionIntervalSource[]
): Map<string, SuspensionInterval[]> {
  const grouped = new Map<string, SuspensionInterval[]>();
  for (const event of events) {
    if (!event.stockCode || !event.suspendDate) {
      continue;
    }
    if (event.actualResumeDate !== null && event.actualResumeDate < event.suspendDate) {
      continue;
    }
    const list = grouped.get(event.stockCode) ?? [];
    list.push({ start: event.suspendDate, end: event.actualResumeDate });
    grouped.set(event.stockCode, list);
  }

  const result = new Map<string, SuspensionInterval[]>();
  for (const [code, list] of Array.from(grouped.entries())) {
    list.sort((left, right) => left.start.localeCompare(right.start));
    const merged: SuspensionInterval[] = [];
    for (const interval of list) {
      const previous = merged[merged.length - 1];
      if (!previous) {
        merged.push({ ...interval });
        continue;
      }
      // 有开区间时，后续区间都被它覆盖；否则按半开区间判断是否相连
      if (previous.end === null) {
        continue;
      }
      if (interval.start <= previous.end) {
        if (interval.end === null || interval.end > previous.end) {
          previous.end = interval.end;
        }
        continue;
      }
      merged.push({ ...interval });
    }
    result.set(code, merged);
  }
  return result;
}

/**
 * 判断 [from, to] 是否全部落在合并后的停牌区间内。
 * @param intervals 升序、无重叠区间
 * @param from 首个缺失交易日
 * @param to 最新交易日
 */
export function isTailCovered(
  intervals: readonly SuspensionInterval[],
  from: string,
  to: string
): boolean {
  let cursor = from;
  for (const interval of intervals) {
    if (interval.end !== null && interval.end <= cursor) {
      continue;
    }
    if (interval.start > cursor) {
      return false;
    }
    // end 为 null 表示永久打开；end > to 表示覆盖到最新交易日之后
    if (interval.end === null || interval.end > to) {
      return true;
    }
    cursor = interval.end;
  }
  return false;
}

/** 取日历中第一个不早于 date 的下标（二分查找） */
function lowerBoundIndex(calendar: readonly string[], date: string): number {
  let low = 0;
  let high = calendar.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (calendar[mid] < date) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

/**
 * 计算有效缺失首日：从 from 起沿交易日历前进，跳过被停牌区间覆盖的交易日。
 *
 * intervals 必须升序、无重叠（buildSuspensionIntervals 的输出）。
 * 停牌日不可能有行情，因此不能作为“最早缺失日期”展示；
 * 该值只用于统计与展示，不改变下载起点。
 * @param calendar 升序交易日
 * @param intervals 该股票的合并停牌区间
 * @param from 首个缺失交易日
 * @param to 最新交易日（含）
 * @returns 首个未被覆盖的交易日；[from, to] 全部被覆盖时返回 null
 */
export function firstUncoveredTradingDay(
  calendar: readonly string[],
  intervals: readonly SuspensionInterval[],
  from: string,
  to: string
): string | null {
  if (!from || from > to) {
    return null;
  }

  let cursor = 0;
  for (let index = lowerBoundIndex(calendar, from); index < calendar.length; index += 1) {
    const date = calendar[index];
    if (date > to) {
      break;
    }
    // 跳过已经结束在当前日期之前的区间；end 为 null 表示永久停牌，不推进
    while (
      cursor < intervals.length &&
      intervals[cursor].end !== null &&
      (intervals[cursor].end as string) <= date
    ) {
      cursor += 1;
    }
    const interval = intervals[cursor];
    const covered =
      interval !== undefined &&
      interval.start <= date &&
      (interval.end === null || interval.end > date);
    if (!covered) {
      return date;
    }
  }
  return null;
}

/**
 * 取日历中严格晚于 date 的首个交易日（二分查找，避免逐任务线性扫描）。
 */
export function nextTradingDayFast(
  calendar: readonly string[],
  date: string
): string | null {
  let low = 0;
  let high = calendar.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (calendar[mid] <= date) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low < calendar.length ? calendar[low] : null;
}

/**
 * 计算任务缺失分类。
 *
 * 规则：firstMissingDate 到 latestTradeDate 的每个交易日都必须被
 * 已确认停牌区间覆盖；只覆盖首日不算，避免隐藏复牌后的真实缺口。
 * 停复牌数据不是 ok 时，全部按真实缺口处理。
 */
export function classifyIncrementalTasks(
  tasks: readonly IncrementalTaskLike[],
  calendar: readonly string[],
  latestTradeDate: string,
  suspensionEvents: readonly SuspensionIntervalSource[],
  suspensionDataState: SuspensionDataState
): ClassifiedIncrementalTask[] {
  const intervalsByCode =
    suspensionDataState === 'ok' ? buildSuspensionIntervals(suspensionEvents) : new Map();

  return tasks.map(task => {
    if (!task.lastSuccessDate) {
      return {
        taskKey: task.taskKey,
        stockCode: task.stockCode,
        dataKind: task.dataKind,
        lastSuccessDate: null,
        firstMissingDate: null,
        effectiveFirstMissingDate: null,
        suspensionCovered: false,
      };
    }

    const firstMissingDate = nextTradingDayFast(calendar, task.lastSuccessDate);
    if (!firstMissingDate || firstMissingDate > latestTradeDate) {
      return {
        taskKey: task.taskKey,
        stockCode: task.stockCode,
        dataKind: task.dataKind,
        lastSuccessDate: task.lastSuccessDate,
        firstMissingDate: null,
        effectiveFirstMissingDate: null,
        suspensionCovered: false,
      };
    }

    const intervals = task.stockCode ? intervalsByCode.get(task.stockCode) : undefined;
    const suspensionCovered =
      suspensionDataState === 'ok' &&
      intervals !== undefined &&
      isTailCovered(intervals, firstMissingDate, latestTradeDate);
    // 停牌覆盖任务不参与统计；停复牌数据非 ok 时 intervals 为空，自动退化为 firstMissingDate
    const effectiveFirstMissingDate = suspensionCovered
      ? null
      : firstUncoveredTradingDay(
          calendar,
          intervals ?? [],
          firstMissingDate,
          latestTradeDate
        ) ?? firstMissingDate;

    return {
      taskKey: task.taskKey,
      stockCode: task.stockCode,
      dataKind: task.dataKind,
      lastSuccessDate: task.lastSuccessDate,
      firstMissingDate,
      effectiveFirstMissingDate,
      suspensionCovered,
    };
  });
}

/**
 * 计算需要刷新的交易日列表。
 * - 首次：最近 bootstrap 个交易日（包含最新交易日）
 * - 已同步：游标之后的交易日；若已到最新交易日，仍重取最新日以刷新当日快照
 * - 超过上限时只处理最近的 maxDays 个交易日，避免无界请求
 */
export function resolveRefreshDates(
  calendar: readonly string[],
  latestTradeDate: string,
  syncedThrough: string | null,
  bootstrapDays: number = SUSPENSION_BOOTSTRAP_TRADING_DAYS,
  maxDays: number = SUSPENSION_MAX_REFRESH_TRADING_DAYS
): string[] {
  const upToLatest = calendar.filter(date => date <= latestTradeDate);
  if (upToLatest.length === 0) {
    return [];
  }

  let dates: string[];
  if (syncedThrough === null) {
    dates = upToLatest.slice(-Math.max(1, bootstrapDays));
  } else if (syncedThrough >= latestTradeDate) {
    // 同日刷新：重取最新交易日，保证当日新增停牌/复牌能更新
    dates = [latestTradeDate];
  } else {
    dates = upToLatest.filter(date => date > syncedThrough);
  }

  if (dates.length === 0) {
    return [];
  }
  return dates.slice(-Math.max(1, maxDays));
}

/**
 * 取游标之前的最近交易日；用于当日新增/复牌比较。
 */
export function previousTradeDate(
  calendar: readonly string[],
  latestTradeDate: string
): string | null {
  return previousTradingDay(calendar, latestTradeDate);
}
