/**
 * 形态 10 日收益预测特征抽取（纯函数，无 IO）
 *
 * 训练导出与运行时推理共用本文件，输出固定 30 维**未标准化原值**；
 * 标准化在 predictForecast 与训练数据加载阶段用产物中的均值/方差执行，
 * 本文件 MUST NOT 硬编码标准化参数。
 *
 * 特征只用窗口及窗口之前的数据，标签（窗口之后第 10 根）不进入特征。
 */
import { classifyTrend, classifyVolatility, classifyVolume } from './context';
import { windowReturn, windowVolatility, type CandidateWindow, type SimilarityBar } from './similarity';
import {
  FORECAST_FEATURE_DIM,
  FORECAST_FEATURE_NAMES,
  FORECAST_FULL_PRIOR_BARS,
  FORECAST_MIN_PRIOR_BARS,
} from './forecastTypes';

/** 有效正有限收盘价 */
function validClose(value: number | null): number {
  if (value === null || !Number.isFinite(value) || value <= 0) {
    throw new Error(`窗口包含无效收盘价：${value}`);
  }
  return value;
}

/** 等距线性重采样到 count 个点 */
function resample(values: readonly number[], count: number): number[] {
  if (values.length === count) {
    return [...values];
  }
  const result: number[] = [];
  for (let i = 0; i < count; i++) {
    const position = (i * (values.length - 1)) / (count - 1);
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    if (lower === upper) {
      result.push(values[lower]);
      continue;
    }
    const weight = position - lower;
    result.push(values[lower] * (1 - weight) + values[upper] * weight);
  }
  return result;
}

/** Z-normalize（标准差为 0 时全 0） */
function zNormalize(values: readonly number[]): number[] {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance =
    values.reduce((sum, value) => sum + (value - mean) * (value - mean), 0) / values.length;
  const std = Math.sqrt(variance);
  if (std <= 0 || !Number.isFinite(std)) {
    return values.map(() => 0);
  }
  return values.map(value => (value - mean) / std);
}

/** 对点列做最小二乘线性斜率 */
function leastSquaresSlope(values: readonly number[]): number {
  const n = values.length;
  if (n < 2) {
    return 0;
  }
  const meanX = (n - 1) / 2;
  const meanY = values.reduce((sum, value) => sum + value, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (i - meanX) * (values[i] - meanY);
    den += (i - meanX) * (i - meanX);
  }
  return den > 0 ? num / den : 0;
}

/** 等分 segments 段，逐段求最小二乘斜率 */
function segmentSlopes(values: readonly number[], segments: number): number[] {
  const result: number[] = [];
  for (let seg = 0; seg < segments; seg++) {
    const from = Math.floor((seg * values.length) / segments);
    const to = Math.floor(((seg + 1) * values.length) / segments);
    result.push(leastSquaresSlope(values.slice(from, Math.max(from + 2, to))));
  }
  return result;
}

/**
 * 抽取窗口的 30 维未标准化原值特征
 *
 * @throws 窗口前历史不足 `FORECAST_MIN_PRIOR_BARS`、窗口长度不足或收盘价非正/非有限时抛出可读错误
 */
export function extractForecastFeatures(
  bars: readonly SimilarityBar[],
  window: CandidateWindow
): number[] {
  const { startIndex, endIndex } = window;
  const length = endIndex - startIndex + 1;
  if (length < 2) {
    throw new Error(`预测特征窗口长度不足：${length}`);
  }
  if (startIndex < FORECAST_MIN_PRIOR_BARS) {
    throw new Error(`预测特征窗口之前历史不足 ${FORECAST_MIN_PRIOR_BARS} 根：实际 ${startIndex}`);
  }
  if (endIndex >= bars.length) {
    throw new Error('预测特征窗口越过 K 线序列末端');
  }

  const closes: number[] = [];
  for (let i = startIndex; i <= endIndex; i++) {
    closes.push(validClose(bars[i].close));
  }

  // 形状：9 点等距重采样 + Z-normalize；4 段斜率
  const zShape = zNormalize(resample(closes, 9));
  const slopes = segmentSlopes(zShape, 4);

  // 形状：窗口累计收益、最大回撤（相对窗口首根）
  const ret = windowReturn(closes);
  const base = closes[0];
  let maxDrawdown = 0;
  for (const close of closes) {
    const dd = close / base - 1;
    if (dd < maxDrawdown) {
      maxDrawdown = dd;
    }
  }

  // 波动量价
  const vol = windowVolatility(closes);
  let ampSum = 0;
  let ampCount = 0;
  let posSum = 0;
  let posCount = 0;
  let windowVolumeSum = 0;
  let windowVolumeCount = 0;
  for (let i = startIndex; i <= endIndex; i++) {
    const bar = bars[i];
    const close = closes[i - startIndex];
    if (bar.high !== null && bar.low !== null && Number.isFinite(bar.high) && Number.isFinite(bar.low)) {
      const range = bar.high - bar.low;
      ampSum += range / close;
      ampCount += 1;
      posSum += range > 0 ? (close - bar.low) / range : 0.5;
      posCount += 1;
    }
    if (bar.volume !== null && Number.isFinite(bar.volume) && bar.volume >= 0) {
      windowVolumeSum += bar.volume;
      windowVolumeCount += 1;
    }
  }
  const avgAmplitude = ampCount > 0 ? ampSum / ampCount : 0;
  const avgClosePosition = posCount > 0 ? posSum / posCount : 0.5;

  // 前置 60 根（不足则按可用区段）用于量比与高低点位置
  const priorFrom = Math.max(0, startIndex - FORECAST_FULL_PRIOR_BARS);
  let priorVolumeSum = 0;
  let priorVolumeCount = 0;
  let priorHigh = -Infinity;
  let priorLow = Infinity;
  for (let i = priorFrom; i < startIndex; i++) {
    const bar = bars[i];
    if (bar.volume !== null && Number.isFinite(bar.volume) && bar.volume >= 0) {
      priorVolumeSum += bar.volume;
      priorVolumeCount += 1;
    }
    if (bar.high !== null && Number.isFinite(bar.high) && bar.high > priorHigh) {
      priorHigh = bar.high;
    }
    if (bar.low !== null && Number.isFinite(bar.low) && bar.low < priorLow) {
      priorLow = bar.low;
    }
  }
  const windowAvgVolume = windowVolumeCount > 0 ? windowVolumeSum / windowVolumeCount : null;
  const priorAvgVolume = priorVolumeCount > 0 ? priorVolumeSum / priorVolumeCount : null;
  const volumeRatio =
    windowAvgVolume !== null && priorAvgVolume !== null && priorAvgVolume > 0
      ? windowAvgVolume / priorAvgVolume
      : 1;
  const lastClose = closes[closes.length - 1];
  const distToHigh = Number.isFinite(priorHigh) && priorHigh > 0 ? lastClose / priorHigh - 1 : 0;
  const distToLow = Number.isFinite(priorLow) && priorLow > 0 ? lastClose / priorLow - 1 : 0;

  // 上下文 one-hot
  const trend = classifyTrend(bars, startIndex);
  const volatilityBucket = classifyVolatility(closes);
  const volumeBucket = classifyVolume(bars, startIndex, endIndex);

  const features: number[] = [
    ...zShape,
    ...slopes,
    ret,
    maxDrawdown,
    vol,
    avgAmplitude,
    volumeRatio,
    avgClosePosition,
    trend === 'up' ? 1 : 0,
    trend === 'down' ? 1 : 0,
    trend === 'flat' ? 1 : 0,
    volatilityBucket === 'low' ? 1 : 0,
    volatilityBucket === 'mid' ? 1 : 0,
    volatilityBucket === 'high' ? 1 : 0,
    volumeBucket === 'shrink' ? 1 : 0,
    volumeBucket === 'normal' ? 1 : 0,
    volumeBucket === 'expand' ? 1 : 0,
    distToHigh,
    distToLow,
  ];

  if (features.length !== FORECAST_FEATURE_DIM || features.length !== FORECAST_FEATURE_NAMES.length) {
    throw new Error(
      `预测特征维度不匹配：期望 ${FORECAST_FEATURE_DIM}，实际 ${features.length}`
    );
  }
  return features;
}
