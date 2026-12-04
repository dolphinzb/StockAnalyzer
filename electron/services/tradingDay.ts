/**
 * 交易日工具：本地日期换算、交易日判定与最近交易日推导
 *
 * 数据来源：
 * - 交易日历读自行情库 `market_data.db` 的 `trading_calendar` 表
 * - 行情库不可用、日历为空或日历未更新时，统一回退为「排除周末」规则并记录 warn
 *
 * 该模块不依赖任何 K 线下载逻辑，价格回退、图表读取等只需交易日口径的场景可直接复用。
 */

import log from 'electron-log';
import { getMarketDb } from '../marketDatabase';
import { listTradingCalendar } from './marketRepository';

/** 应用层交易日历缓存（同一本地日复用，避免每次判定都查库） */
let calendarCache: string[] | null = null;
/** 缓存对应的本地日期（YYYYMMDD） */
let calendarCacheDate = '';

/**
 * 本地时区日期转 YYYYMMDD
 * @param date 基准日期（默认当前时间）
 */
export function localDateYmd(date: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

/**
 * 交易日历日期（YYYY-MM-DD）转 YYYYMMDD
 * @param date YYYY-MM-DD
 */
function toYmd(date: string): string {
  return date.replace(/-/g, '');
}

/**
 * 读取交易日历（应用层同日复用缓存；空结果不缓存，便于同步完成后即时生效）
 * @throws 行情库不可用时向上抛出，由调用方决定回退规则
 */
function getTradingCalendarCached(): string[] {
  const cacheKey = localDateYmd();
  if (calendarCacheDate === cacheKey && calendarCache !== null) {
    return calendarCache;
  }

  const calendar = listTradingCalendar(getMarketDb());
  if (calendar.length === 0) {
    return calendar;
  }
  calendarCache = calendar;
  calendarCacheDate = cacheKey;
  return calendar;
}

/**
 * 回退规则：排除周六周日，取不晚于今天的最近一日（本地时区）
 * @param today 基准日期（默认当前时间）
 * @returns YYYYMMDD
 */
export function lastWeekdayYmd(today: Date = new Date()): string {
  const date = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  while (date.getDay() === 0 || date.getDay() === 6) {
    date.setDate(date.getDate() - 1);
  }
  return localDateYmd(date);
}

/**
 * 判断今天是否为交易日
 * 优先使用行情库交易日历，不可用时回退到周末排除规则
 * @returns 是否为交易日
 */
export async function isTradingDay(): Promise<boolean> {
  const today = localDateYmd();

  try {
    const calendar = getTradingCalendarCached();
    const iso = `${today.slice(0, 4)}-${today.slice(4, 6)}-${today.slice(6, 8)}`;
    const isOpen = calendar.includes(iso);

    log.debug(`交易日历查询: ${iso}, isOpen=${isOpen}`);
    return isOpen;
  } catch (error) {
    log.warn(
      `交易日历不可用，使用周末排除规则: ${error instanceof Error ? error.message : String(error)}`
    );
    const day = new Date().getDay();
    return day !== 0 && day !== 6;
  }
}

/**
 * 获取最近交易日：交易日历中不晚于「今天」的最后一天（本地时区口径）
 * 回退（任一情况都记 warn，且不得把过期日历的末条当作终点）：
 * - 日历为空
 * - 行情库不可用
 * - 日历最后一条早于今天（年度文件未更新）
 * @param today 基准日期（默认当前时间，测试可注入）
 * @returns YYYYMMDD
 */
export async function getLastTradingDay(today: Date = new Date()): Promise<string> {
  const todayYmd = localDateYmd(today);

  try {
    const calendar = getTradingCalendarCached();
    if (calendar.length === 0) {
      log.warn('交易日历为空，回退为排除周末规则计算最近交易日');
      return lastWeekdayYmd(today);
    }

    const lastYmd = toYmd(calendar[calendar.length - 1]);
    if (lastYmd < todayYmd) {
      log.warn(`交易日历最后一条 ${lastYmd} 早于今天 ${todayYmd}（日历未更新），回退为排除周末规则`);
      return lastWeekdayYmd(today);
    }

    // 日历含全年未来交易日，从后往前取最后一个 <= 今天
    for (let i = calendar.length - 1; i >= 0; i--) {
      const ymd = toYmd(calendar[i]);
      if (ymd <= todayYmd) {
        return ymd;
      }
    }

    log.warn(`交易日历中未找到不晚于 ${todayYmd} 的交易日，回退为排除周末规则`);
    return lastWeekdayYmd(today);
  } catch (error) {
    log.warn(
      `交易日历查询失败，回退为排除周末规则: ${error instanceof Error ? error.message : String(error)}`
    );
    return lastWeekdayYmd(today);
  }
}

/** 清空交易日历缓存（交易日历同步完成后可调用，或测试注入） */
export function resetTradingCalendarCache(): void {
  calendarCache = null;
  calendarCacheDate = '';
}
