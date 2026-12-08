/**
 * 形态上下文特征抽取与条件分层统计（纯函数）
 *
 * 设计要点（design D9）：
 * - 趋势/波动率/量能/市场环境只作为**分层维度**，不进入相似度打分
 * - 分桶边界固定，避免用户随意调参造成过拟合
 * - 桶内样本 < 10 时只给样本数，不给结论
 */
import type {
  ForwardReturnSummary,
  MarketRegime,
  SimilarityHit,
  TrendBucket,
  VolatilityBucket,
  VolumeBucket,
} from '../types';
import { summarize } from './forwardReturn';
import { windowVolatility, type SimilarityBar } from './similarity';

/** 分层维度 */
export const CONDITION_DIMENSIONS = ['trend', 'volatility', 'volume', 'marketRegime'] as const;
export type ConditionDimension = (typeof CONDITION_DIMENSIONS)[number];

/** 各维度的固定桶顺序（输出顺序稳定，便于前端折叠分区） */
export const DIMENSION_BUCKETS: Record<ConditionDimension, string[]> = {
  trend: ['up', 'down', 'flat'],
  volatility: ['low', 'mid', 'high'],
  volume: ['shrink', 'normal', 'expand'],
  marketRegime: ['strong', 'weak'],
};

/** 趋势判定阈值：MA20 相对斜率 ±0.5% */
const TREND_SLOPE_THRESHOLD = 0.005;
/** 趋势兜底阈值：60 日累计涨跌幅 ±5% */
const TREND_RETURN_THRESHOLD = 0.05;
/** 低波动上限（日收益标准差） */
const VOLATILITY_LOW_MAX = 0.018;
/** 高波动下限 */
const VOLATILITY_HIGH_MIN = 0.032;
/** 缩量/放量阈值（窗口均量 ÷ 前 60 日均量） */
const VOLUME_SHRINK_MAX = 0.8;
const VOLUME_EXPAND_MIN = 1.2;

/** 收盘价均值（区间 [from, to)，越界部分忽略） */
function meanClose(bars: readonly SimilarityBar[], from: number, to: number): number | null {
  let sum = 0;
  let count = 0;
  for (let i = Math.max(0, from); i < Math.min(bars.length, to); i++) {
    const close = bars[i].close;
    if (close !== null && Number.isFinite(close) && close > 0) {
      sum += close;
      count += 1;
    }
  }
  return count === 0 ? null : sum / count;
}

/**
 * 前置趋势分档：MA20 斜率 + 60 日累计涨幅
 *
 * 形态窗口之前的趋势（窗口内走势不参与判定，避免把形态本身当成前置条件）。
 * 数据不足时退化为 `flat`，不猜测。
 */
export function classifyTrend(bars: readonly SimilarityBar[], startIndex: number): TrendBucket {
  const end = startIndex;
  const maNow = meanClose(bars, end - 20, end);
  const maPrev = meanClose(bars, end - 25, end - 5);
  if (maNow !== null && maPrev !== null && maPrev > 0) {
    const slope = (maNow - maPrev) / maPrev;
    if (slope > TREND_SLOPE_THRESHOLD) {
      return 'up';
    }
    if (slope < -TREND_SLOPE_THRESHOLD) {
      return 'down';
    }
  }

  const last = bars[end - 1]?.close;
  const sixtyAgo = bars[end - 61]?.close;
  if (
    last !== null &&
    last !== undefined &&
    sixtyAgo !== null &&
    sixtyAgo !== undefined &&
    Number.isFinite(last) &&
    Number.isFinite(sixtyAgo) &&
    sixtyAgo > 0
  ) {
    const cumulative = last / sixtyAgo - 1;
    if (cumulative > TREND_RETURN_THRESHOLD) {
      return 'up';
    }
    if (cumulative < -TREND_RETURN_THRESHOLD) {
      return 'down';
    }
  }
  return 'flat';
}

/** 波动率分档：窗口内日收益标准差 */
export function classifyVolatility(windowCloses: readonly number[]): VolatilityBucket {
  const volatility = windowVolatility(windowCloses);
  if (volatility < VOLATILITY_LOW_MAX) {
    return 'low';
  }
  if (volatility > VOLATILITY_HIGH_MIN) {
    return 'high';
  }
  return 'mid';
}

/**
 * 量能分档：窗口均量 ÷ 窗口之前 60 日均量
 *
 * 任一均量缺失或为 0 时返回 `normal`（不把缺失当成缩量）。
 */
export function classifyVolume(
  bars: readonly SimilarityBar[],
  startIndex: number,
  endIndex: number
): VolumeBucket {
  let windowSum = 0;
  let windowCount = 0;
  for (let i = startIndex; i <= endIndex && i < bars.length; i++) {
    const volume = bars[i].volume;
    if (volume !== null && Number.isFinite(volume) && volume >= 0) {
      windowSum += volume;
      windowCount += 1;
    }
  }
  const windowAvg = windowCount === 0 ? null : windowSum / windowCount;

  let priorSum = 0;
  let priorCount = 0;
  for (let i = Math.max(0, startIndex - 60); i < startIndex; i++) {
    const volume = bars[i].volume;
    if (volume !== null && Number.isFinite(volume) && volume >= 0) {
      priorSum += volume;
      priorCount += 1;
    }
  }
  const priorAvg = priorCount === 0 ? null : priorSum / priorCount;

  if (windowAvg === null || priorAvg === null || priorAvg <= 0) {
    return 'normal';
  }
  const ratio = windowAvg / priorAvg;
  if (ratio < VOLUME_SHRINK_MAX) {
    return 'shrink';
  }
  if (ratio > VOLUME_EXPAND_MIN) {
    return 'expand';
  }
  return 'normal';
}

/**
 * 市场环境分档：同期等权基准 20 日累计收益
 *
 * 基准不可用（null）时按 `weak` 归档，并在结果告警中说明基准缺失。
 */
export function classifyMarketRegime(benchmarkCumulativeReturn: number | null): MarketRegime {
  if (benchmarkCumulativeReturn === null || !Number.isFinite(benchmarkCumulativeReturn)) {
    return 'weak';
  }
  return benchmarkCumulativeReturn >= 0 ? 'strong' : 'weak';
}

/** 命中片段的分层标签 */
export interface HitConditions {
  trend: TrendBucket;
  volatility: VolatilityBucket;
  volume: VolumeBucket;
  marketRegime: MarketRegime;
}

/** 聚合一个命中集合的周期统计 */
export function aggregateHits(
  hits: readonly SimilarityHit[],
  horizons: readonly number[]
): ForwardReturnSummary[] {
  if (hits.length === 0) {
    return [];
  }
  const stats: ForwardReturnSummary[] = [];
  for (let index = 0; index < horizons.length; index++) {
    stats.push(
      summarize(
        hits.map(hit => hit.forwardReturns[index] ?? null),
        horizons[index],
        {
          mfe: hits.map(hit => hit.mfe),
          mae: hits.map(hit => hit.mae),
          mfeDay: hits.map(hit => hit.mfeDay),
          maeDay: hits.map(hit => hit.maeDay),
        }
      )
    );
  }
  return stats;
}

/**
 * 条件分层聚合
 *
 * 每个维度按固定桶顺序输出；空桶不输出（避免页面出现一片 0 样本分区）。
 */
export function aggregateByCondition(
  hits: readonly SimilarityHit[],
  dimension: ConditionDimension,
  horizons: readonly number[]
): Array<{ dimension: ConditionDimension; bucket: string; stats: ForwardReturnSummary[] }> {
  const buckets = DIMENSION_BUCKETS[dimension];
  const grouped = new Map<string, SimilarityHit[]>();
  for (const hit of hits) {
    const bucket = hit.context[dimension];
    const list = grouped.get(bucket) ?? [];
    list.push(hit);
    grouped.set(bucket, list);
  }

  const result: Array<{ dimension: ConditionDimension; bucket: string; stats: ForwardReturnSummary[] }> = [];
  for (const bucket of buckets) {
    const bucketHits = grouped.get(bucket);
    if (!bucketHits || bucketHits.length === 0) {
      continue;
    }
    result.push({ dimension, bucket, stats: aggregateHits(bucketHits, horizons) });
  }
  return result;
}
