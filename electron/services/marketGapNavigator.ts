/**
 * 缺口日期探针
 *
 * 搜狐 `hisHq` 的返回规则是「起点当天必须有数据，否则返回空；连续段遇到长缺口立即截断」，
 * 因此当搜狐响应为空时，无法仅凭搜狐判断「缺口之后第一个有数据的交易日」。
 *
 * 本模块调用东方财富 K 线接口，只读取日期列，用作续拉起点的**导航**：
 * - MUST NOT 写入任何 K 线或因子
 * - MUST NOT 参与复权因子推导
 * - 任何网络/结构异常都返回 `null`，由调用方降级处理，不抛错
 */

import log from 'electron-log';
import type { MarketHttpFetch } from './marketUniverseService';

/** 东财历史 K 线接口 */
export const EASTMONEY_KLINE_API = 'https://push2his.eastmoney.com/api/qt/stock/kline/get';
/** 探针请求缺省起止（调用方未指定时取全历史） */
export const NAVIGATION_BEG = '19900101';
export const NAVIGATION_END = '20500101';
/** 单次返回条数上限（按调用方区间请求，这里只作上限保护） */
export const NAVIGATION_LMT = 100000;
/** 探针请求头 */
const NAVIGATION_HEADERS: Record<string, string> = {
  Referer: 'https://quote.eastmoney.com/',
  'User-Agent': 'Mozilla/5.0',
};

/** 探针目标证券 */
export interface NavigationTarget {
  code: string;
  exchange: string;
}

/** 探针依赖（fetchText 由同步服务注入，带限速） */
export interface NavigationDeps {
  fetchText: MarketHttpFetch;
}

/** 日期探针接口 */
export interface GapNavigator {
  /** 返回 `[start, end]` 内「有数据的交易日」（升序）；探针不可用时返回 null */
  fetchDates(target: NavigationTarget, start: string, end: string): Promise<string[] | null>;
}

/** 证券代码 → 东财 secid（沪市 1.，深市/其它 0.） */
export function toEastmoneySecid(code: string, exchange: string): string {
  return `${exchange === 'SH' ? 1 : 0}.${code}`;
}

/**
 * 构造东财历史 K 线请求 URL（只取日期列 `f51`）
 *
 * `startDate` / `endDate` 为 `YYYY-MM-DD` 或 `YYYYMMDD`；缺省取全历史。
 * 探针按调用方给定的缺口区间请求，避免每次都拉全历史。
 */
export function buildEastmoneyKlineUrl(
  target: NavigationTarget,
  startDate: string = NAVIGATION_BEG,
  endDate: string = NAVIGATION_END
): string {
  const params = new URLSearchParams({
    secid: toEastmoneySecid(target.code, target.exchange),
    fields1: 'f1,f2',
    fields2: 'f51',
    klt: '101',
    fqt: '0',
    beg: startDate.replace(/-/g, ''),
    end: endDate.replace(/-/g, ''),
    lmt: String(NAVIGATION_LMT),
  });
  return `${EASTMONEY_KLINE_API}?${params.toString()}`;
}

/**
 * 解析东财响应中的日期列
 * @returns 升序去重日期数组；结构异常返回 null；`data` 为空表示该证券无任何数据，返回空数组
 */
export function parseEastmoneyKlineDates(text: string): string[] | null {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const data = (payload as { data?: unknown }).data;
  if (data === null || data === undefined) {
    return [];
  }
  if (typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }
  const klines = (data as { klines?: unknown }).klines;
  if (!Array.isArray(klines)) {
    return null;
  }

  const dates: string[] = [];
  for (const row of klines) {
    if (typeof row !== 'string') {
      continue;
    }
    const date = row.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      dates.push(date);
    }
  }
  return Array.from(new Set(dates)).sort();
}

/** 创建东财日期探针 */
export function createEastmoneyGapNavigator(deps: NavigationDeps): GapNavigator {
  return {
    async fetchDates(target, start, end) {
      try {
        const text = await deps.fetchText({
          url: buildEastmoneyKlineUrl(target, start, end),
          headers: { ...NAVIGATION_HEADERS },
        });
        const dates = parseEastmoneyKlineDates(text);
        if (dates === null) {
          log.warn(`缺口日期探针响应异常，降级逐日探测: ${target.code}`);
          return null;
        }
        return dates.filter(date => date >= start && date <= end);
      } catch (error) {
        log.warn(`缺口日期探针失败，降级逐日探测: ${target.code} ${String(error)}`);
        return null;
      }
    },
  };
}
