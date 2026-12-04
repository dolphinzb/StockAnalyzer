/**
 * 自选股 K 线读取适配层
 *
 * 数据来源：行情库 `market_data.db`（业务库 `kline_*` 表已停写，不再读取）
 *
 * 职责：
 * - 把自选股的复权口径（`'' | 'qfq'`）与周期（`d | w | m`）映射到行情库查询口径
 * - 把 `MarketKlineBar` 适配为渲染层既有的 `KlineData`，使图表、形态识别、网格仿真零改动
 * - 行情库未初始化或读取失败时返回空数组，交由界面展示「暂无数据」提示
 */

import log from 'electron-log';
import type {
  KlineData,
  KlinePeriod,
  MarketKlineAdjust,
  MarketKlineBar,
} from '../../shared/types';
import { getMarketDb } from '../marketDatabase';
import { readMarketKline } from './marketRepository';

/** 自选股复权类型（业务库口径，对外契约保持不变） */
export type WatchlistKlineAdjust = '' | 'qfq';

/**
 * 自选股复权类型映射到行情库口径
 * @param adjustType 自选股复权类型
 */
export function toMarketAdjust(adjustType: WatchlistKlineAdjust): MarketKlineAdjust {
  return adjustType === 'qfq' ? 'qfq' : 'none';
}

/**
 * 把行情库返回记录适配为 `KlineData`
 *
 * 行情库已按口径算好涨跌与振幅，这里只补齐自选股侧的历史元字段：
 * - `id` 取结果集内递增序号（行情库无自增主键）
 * - `stockCode` / `adjustType` 回显请求值
 * - `createdAt` / `updatedAt` 无对应存储，置空字符串
 *
 * @param bars 行情库返回记录（已按交易日升序）
 * @param stockCode 请求的股票代码
 * @param adjustType 请求的复权类型
 */
export function toKlineData(
  bars: readonly MarketKlineBar[],
  stockCode: string,
  adjustType: WatchlistKlineAdjust
): KlineData[] {
  return bars.map((bar, index) => ({
    id: index + 1,
    stockCode,
    tradeDate: bar.tradeDate,
    adjustType,
    open: bar.open,
    close: bar.close,
    high: bar.high,
    low: bar.low,
    volume: bar.volume,
    amount: bar.amount,
    amplitude: bar.amplitude,
    changePercent: bar.changePercent,
    changeAmount: bar.changeAmount,
    turnoverRate: bar.turnoverRate,
    createdAt: '',
    updatedAt: '',
  }));
}

/**
 * 读取自选股某股票某周期某复权口径的全部历史 K 线
 *
 * @param stockCode 股票代码（纯数字）
 * @param adjustType 复权类型：`''` 不复权 | `'qfq'` 前复权
 * @param period K 线周期：`d` 日线 | `w` 周线 | `m` 月线
 * @returns 按交易日升序的 `KlineData`；无数据或行情库不可用时为空数组
 */
export function readWatchlistKline(
  stockCode: string,
  adjustType: WatchlistKlineAdjust,
  period: KlinePeriod = 'd'
): KlineData[] {
  if (!stockCode) {
    return [];
  }

  try {
    const bars = readMarketKline(getMarketDb(), {
      stockCode,
      period,
      adjust: toMarketAdjust(adjustType),
    });
    return toKlineData(bars, stockCode, adjustType);
  } catch (error) {
    // 行情库未初始化/读取失败按无数据处理，不向渲染层抛错：图表应显示空态而不是错误弹窗
    log.warn(
      `读取行情库 K 线失败 ${stockCode}/${period}/${adjustType}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return [];
  }
}
