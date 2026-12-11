/**
 * 交易日历共享缓存
 *
 * 行情更新、任务链路与价格回退等读取路径共用这一份缓存；
 * 更新交易日历后统一通过 invalidateTradingCalendarCache() 失效。
 */

import type { MarketDatabase } from '../marketDatabase';
import { listTradingCalendar } from './marketRepository';

let calendarCache: string[] | null = null;
/** 缓存对应的本地日期（YYYYMMDD） */
let calendarCacheDate = '';

/** 本地时区日期转 YYYYMMDD */
function localDateYmd(date: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

/**
 * 读取交易日历（本地日缓存；空结果不缓存，便于同步完成后即时生效）
 * @throws 行情库不可用时向上抛出，由调用方决定 fallback
 */
export function getTradingCalendarCached(db: MarketDatabase): string[] {
  const cacheKey = localDateYmd();
  if (calendarCacheDate === cacheKey && calendarCache !== null) {
    return calendarCache;
  }

  const calendar = listTradingCalendar(db);
  if (calendar.length === 0) {
    return calendar;
  }
  calendarCache = calendar;
  calendarCacheDate = cacheKey;
  return calendar;
}

/** 清空交易日历缓存（交易日历更新成功后调用，或测试注入） */
export function invalidateTradingCalendarCache(): void {
  calendarCache = null;
  calendarCacheDate = '';
}
