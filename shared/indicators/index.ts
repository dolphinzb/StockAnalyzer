import type { IndicatorsConfig, MaSeries, SubIndicatorType } from '../types';
import { computeMaSeries } from './ma';
import { computeBOLL, type BollSeries } from './boll';
import { computeKDJ, type KdjSeries, type OhlcBar } from './kdj';
import { computeMACD, type MacdSeries } from './macd';
import { computeRSI } from './rsi';

export { computeMA, computeMaSeries } from './ma';
export { computeEMA } from './ema';
export { computeMACD } from './macd';
export type { MacdParams, MacdSeries } from './macd';
export { computeKDJ } from './kdj';
export type { KdjParams, KdjSeries, OhlcBar } from './kdj';
export { computeRSI } from './rsi';
export { computeBOLL } from './boll';
export type { BollParams, BollSeries } from './boll';

/** RSI 单周期序列（含颜色，便于图例与绘制共用） */
export interface RsiSeriesItem {
  period: number;
  color: string;
  values: Array<number | null>;
}

/** 一次计算产出的全部指标序列 */
export interface IndicatorBundle {
  /** 副图顺序（与配置一致） */
  subPanes: SubIndicatorType[];
  /** 主图均线序列（含 visible，但不含隐藏过滤） */
  ma: MaSeries[];
  /** BOLL 序列；隐藏时为 null */
  boll: BollSeries | null;
  macd: MacdSeries | null;
  kdj: KdjSeries | null;
  rsi: RsiSeriesItem[];
}

/** 指标计算所需的最小 K 线字段 */
export interface IndicatorBar extends OhlcBar {
  close: number | null;
}

/**
 * 按配置计算指标序列。
 *
 * 只计算启用项：BOLL 仅在 `boll.visible` 时计算；MACD/KDJ/RSI 仅在 `subPanes` 中出现时计算。
 * 全部计算为纯函数调用，无 IO、无模块级状态。
 */
export function computeIndicatorSeries(
  bars: ReadonlyArray<IndicatorBar>,
  config: IndicatorsConfig,
): IndicatorBundle {
  const closes = bars.map((bar) => bar.close);
  const subPanes = config.subPanes.slice(0, 2);
  const rsiValues = subPanes.includes('rsi')
    ? computeRSI(closes, config.rsi.periods)
    : [];

  return {
    subPanes,
    ma: computeMaSeries(closes, config.ma.lines),
    boll: config.boll.visible ? computeBOLL(closes, { period: config.boll.period, multiplier: config.boll.multiplier }) : null,
    macd: subPanes.includes('macd')
      ? computeMACD(closes, { fast: config.macd.fast, slow: config.macd.slow, signal: config.macd.signal })
      : null,
    kdj: subPanes.includes('kdj')
      ? computeKDJ(bars, { period: config.kdj.period, kPeriod: config.kdj.kPeriod, dPeriod: config.kdj.dPeriod })
      : null,
    rsi: rsiValues.map((values, index) => ({
      period: config.rsi.periods[index],
      color: config.rsi.colors[index] ?? config.rsi.colors[config.rsi.colors.length - 1] ?? '#facc15',
      values,
    })),
  };
}
