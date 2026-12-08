/**
 * 命中片段的后续行情统计（纯函数）
 *
 * 口径（design D8）：
 * - 收益按 K 线根数前进（交易日），不使用日历日
 * - 每个周期给完整分布，均值与中位数同时输出（收益右偏，只看均值会被少数暴涨带偏）
 * - 样本数低于门槛时不给结论（指标置 null，只保留样本数）
 * - 随机基线用「按标的派生的固定步长」确定性抽样，不使用随机数
 */
import type {
  BaselineComparison,
  ForwardReturnSummary,
  IndustryPeerComparison,
  PeerWinRateStats,
  SimilarityHit,
  TrendBucket,
} from '../types';
import { enumerateCandidateWindows, type CandidateWindow, type SimilarityBar } from './similarity';

/** 结论性指标的最小样本门槛 */
export const MIN_SAMPLE_SIZE = 10;

/** Wilson 区间使用的 z 值（95%） */
const WILSON_Z = 1.96;

/**
 * 胜率的 Wilson 95% 置信区间
 *
 * 样本数为 0 时返回 null；区间只描述抽样波动，命中样本并不独立，不能据此做显著性判断。
 */
export function wilsonInterval(
  wins: number,
  total: number
): { lower: number; upper: number } | null {
  if (total <= 0) {
    return null;
  }
  const p = wins / total;
  const z2 = WILSON_Z * WILSON_Z;
  const denominator = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denominator;
  const margin =
    (WILSON_Z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denominator;
  return { lower: Math.max(0, center - margin), upper: Math.min(1, center + margin) };
}

/** 单组胜率统计（样本 < 10 时胜率与区间置 null） */
function peerWinRate(values: ReadonlyArray<number | null>): PeerWinRateStats {
  const valid: number[] = [];
  for (const value of values) {
    if (value !== null && Number.isFinite(value)) {
      valid.push(value);
    }
  }
  if (valid.length < MIN_SAMPLE_SIZE) {
    return { sampleSize: valid.length, winRate: null, ciLower: null, ciUpper: null };
  }
  const wins = valid.filter(value => value > 0).length;
  const interval = wilsonInterval(wins, valid.length);
  return {
    sampleSize: valid.length,
    winRate: wins / valid.length,
    ciLower: interval?.lower ?? null,
    ciUpper: interval?.upper ?? null,
  };
}

/**
 * 同行业 vs 非同行业的胜率对照
 *
 * - 按 `industryPeer` 分组，逐 horizon 给两组样本数、胜率与 Wilson 区间
 * - 任一组 < 10 条时该组置 null、胜率差置 null
 * - 不做显著性检验、不输出 p 值（样本存在相关性）
 */
export function compareIndustryPeers(
  hits: readonly SimilarityHit[],
  horizons: readonly number[]
): IndustryPeerComparison[] {
  return horizons.map((horizon, index) => {
    const peerValues: Array<number | null> = [];
    const otherValues: Array<number | null> = [];
    for (const hit of hits) {
      const value = hit.forwardReturns[index] ?? null;
      if (hit.industryPeer) {
        peerValues.push(value);
      } else {
        otherValues.push(value);
      }
    }
    const peer = peerWinRate(peerValues);
    const other = peerWinRate(otherValues);
    return {
      horizon,
      sameIndustry: peer,
      otherIndustry: other,
      winRateDelta:
        peer.winRate !== null && other.winRate !== null ? peer.winRate - other.winRate : null,
      insufficientSample: peer.winRate === null || other.winRate === null,
    };
  });
}
/** 随机基线可用的最小样本量 */
export const BASELINE_MIN_SAMPLE = 100;
/** 每只标的参与基线的窗口上限 */
export const BASELINE_PER_STOCK_CAP = 50;

/** 路径风险指标 */
export interface PathRisk {
  /** 最大有利偏移（相对片段末根收盘价） */
  mfe: number | null;
  /** 最大不利偏移（相对片段末根收盘价） */
  mae: number | null;
  /** MFE 出现在第几根（1 起） */
  mfeDay: number | null;
  /** MAE 出现在第几根（1 起） */
  maeDay: number | null;
}

/**
 * 各周期的后续累计收益
 *
 * 数据不足（越过序列末端或该根收盘价无效）时该周期为 null，不插值、不沿用上一根。
 */
export function forwardReturns(
  bars: readonly SimilarityBar[],
  endIndex: number,
  horizons: readonly number[]
): Array<number | null> {
  const base = bars[endIndex]?.close;
  if (base === null || base === undefined || !Number.isFinite(base) || base <= 0) {
    return horizons.map(() => null);
  }
  return horizons.map(horizon => {
    const bar = bars[endIndex + horizon];
    const close = bar?.close;
    if (close === null || close === undefined || !Number.isFinite(close)) {
      return null;
    }
    return close / base - 1;
  });
}

/**
 * 路径风险指标：统计窗口内的最大有利/不利偏移及其出现时点
 *
 * 使用最高价/最低价衡量盘中最值；基础价为片段末根收盘价。
 */
export function mfeMae(
  bars: readonly SimilarityBar[],
  endIndex: number,
  maxHorizon: number
): PathRisk {
  const base = bars[endIndex]?.close;
  if (base === null || base === undefined || !Number.isFinite(base) || base <= 0) {
    return { mfe: null, mae: null, mfeDay: null, maeDay: null };
  }

  let mfe: number | null = null;
  let mae: number | null = null;
  let mfeDay: number | null = null;
  let maeDay: number | null = null;

  for (let day = 1; day <= maxHorizon; day++) {
    const bar = bars[endIndex + day];
    if (!bar) {
      break;
    }
    if (bar.high !== null && Number.isFinite(bar.high)) {
      const value = bar.high / base - 1;
      if (mfe === null || value > mfe) {
        mfe = value;
        mfeDay = day;
      }
    }
    if (bar.low !== null && Number.isFinite(bar.low)) {
      const value = bar.low / base - 1;
      if (mae === null || value < mae) {
        mae = value;
        maeDay = day;
      }
    }
  }

  return { mfe, mae, mfeDay, maeDay };
}

/** 线性插值分位数（输入需已升序） */
export function percentile(sortedValues: readonly number[], p: number): number | null {
  if (sortedValues.length === 0) {
    return null;
  }
  if (sortedValues.length === 1) {
    return sortedValues[0];
  }
  const clamped = Math.max(0, Math.min(100, p));
  const position = ((sortedValues.length - 1) * clamped) / 100;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) {
    return sortedValues[lower];
  }
  const weight = position - lower;
  return sortedValues[lower] * (1 - weight) + sortedValues[upper] * weight;
}

/** 中位数 */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return percentile(sorted, 50);
}

/** 汇总时可选的附加序列（与 `values` 同长度、元素可为 null） */
export interface SummarizeExtras {
  mfe?: ReadonlyArray<number | null>;
  mae?: ReadonlyArray<number | null>;
  mfeDay?: ReadonlyArray<number | null>;
  maeDay?: ReadonlyArray<number | null>;
}

function meanOf(values: ReadonlyArray<number | null> | undefined): number | null {
  if (!values || values.length === 0) {
    return null;
  }
  let sum = 0;
  let count = 0;
  for (const value of values) {
    if (value !== null && Number.isFinite(value)) {
      sum += value;
      count += 1;
    }
  }
  return count === 0 ? null : sum / count;
}

/**
 * 单周期汇总
 *
 * 样本数 < `MIN_SAMPLE_SIZE` 时只保留 `sampleSize`，其余结论性指标全部为 null。
 */
export function summarize(
  values: ReadonlyArray<number | null>,
  horizon: number,
  extras: SummarizeExtras = {}
): ForwardReturnSummary {
  const valid: number[] = [];
  for (const value of values) {
    if (value !== null && Number.isFinite(value)) {
      valid.push(value);
    }
  }
  const sampleSize = valid.length;
  if (sampleSize < MIN_SAMPLE_SIZE) {
    return {
      horizon,
      sampleSize,
      mean: null,
      median: null,
      winRate: null,
      p10: null,
      p25: null,
      p75: null,
      p90: null,
      mfe: null,
      mae: null,
      mfeDay: null,
      maeDay: null,
      insufficientSample: true,
    };
  }

  const sorted = [...valid].sort((a, b) => a - b);
  const mean = valid.reduce((sum, value) => sum + value, 0) / sampleSize;
  const wins = valid.filter(value => value > 0).length;

  return {
    horizon,
    sampleSize,
    mean,
    median: percentile(sorted, 50),
    winRate: wins / sampleSize,
    p10: percentile(sorted, 10),
    p25: percentile(sorted, 25),
    p75: percentile(sorted, 75),
    p90: percentile(sorted, 90),
    mfe: meanOf(extras.mfe),
    mae: meanOf(extras.mae),
    mfeDay: meanOf(extras.mfeDay),
    maeDay: meanOf(extras.maeDay),
    insufficientSample: false,
  };
}

/** FNV-1a 32 位哈希（用于按标的派生确定性步长，跨平台一致） */
export function hashStockCode(code: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < code.length; i++) {
    hash ^= code.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * 随机窗口基线的确定性抽样
 *
 * 在全部合法窗口中等距抽取，步长由 `hash(stockCode)` 决定偏移，每只标的最多 `perStockCap` 个。
 * 同参数必然产出同一批窗口（不使用随机数），保证结果可复现。
 */
export function selectBaselineWindows(
  bars: readonly SimilarityBar[],
  windowLength: number,
  maxHorizon: number,
  current: CandidateWindow,
  stockCode: string,
  perStockCap: number = BASELINE_PER_STOCK_CAP
): CandidateWindow[] {
  const candidates = enumerateCandidateWindows(bars, {
    windowLength,
    maxHorizon,
    current,
    minStartIndex: 0,
  });
  if (candidates.length === 0) {
    return [];
  }
  const cap = Math.max(1, Math.floor(perStockCap));
  const stride = Math.max(1, Math.floor(candidates.length / cap));
  const offset = hashStockCode(stockCode) % stride;
  const selected: CandidateWindow[] = [];
  for (let index = offset; index < candidates.length && selected.length < cap; index += stride) {
    selected.push(candidates[index]);
  }
  return selected;
}

/** 基线分布（供经验百分位计算用的原始值） */
export interface BaselineValueGroups {
  overall: Map<number, number[]>;
  byTrend: Map<TrendBucket, Map<number, number[]>>;
}

/**
 * 命中样本与基线的对照
 *
 * 只给中位数差、胜率差与经验百分位，不给 p 值（两者不独立同分布，不做显著性结论）。
 */
export function compareToBaseline(
  hitStats: readonly ForwardReturnSummary[],
  baselineValues: ReadonlyMap<number, number[]>,
  bucket: 'overall' | TrendBucket
): BaselineComparison[] {
  const comparisons: BaselineComparison[] = [];
  for (const hit of hitStats) {
    const values = baselineValues.get(hit.horizon) ?? [];
    const sorted = [...values].sort((a, b) => a - b);
    const baselineMedian = percentile(sorted, 50);
    const hitMedian = hit.median;
    if (hitMedian === null || baselineMedian === null || sorted.length === 0) {
      comparisons.push({
        bucket,
        horizon: hit.horizon,
        hitMedian,
        baselineMedian,
        medianDelta: null,
        winRateDelta: null,
        baselinePercentile: null,
      });
      continue;
    }
    const below = sorted.filter(value => value < hitMedian).length;
    const equal = sorted.filter(value => value === hitMedian).length;
    const percentileValue = ((below + equal / 2) / sorted.length) * 100;
    const baselineWins = sorted.filter(value => value > 0).length;
    comparisons.push({
      bucket,
      horizon: hit.horizon,
      hitMedian,
      baselineMedian,
      medianDelta: hitMedian - baselineMedian,
      winRateDelta:
        hit.winRate === null ? null : hit.winRate - baselineWins / sorted.length,
      baselinePercentile: percentileValue,
    });
  }
  return comparisons;
}

/**
 * 后续路径降采样（用于 spaghetti 叠加）
 *
 * 返回累计收益序列（首项 0），固定 `points` 点；可用数据少于 2 根时返回空数组，
 * 不插值伪造不存在的行情。
 */
export function downsamplePath(
  bars: readonly SimilarityBar[],
  endIndex: number,
  horizon: number,
  points = 20
): number[] {
  const base = bars[endIndex]?.close;
  if (base === null || base === undefined || !Number.isFinite(base) || base <= 0) {
    return [];
  }

  const raw: number[] = [0];
  for (let day = 1; day <= horizon; day++) {
    const close = bars[endIndex + day]?.close;
    if (close === null || close === undefined || !Number.isFinite(close)) {
      break;
    }
    raw.push(close / base - 1);
  }
  if (raw.length < 3) {
    return [];
  }

  const target = Math.max(2, Math.floor(points));
  const result: number[] = [];
  for (let i = 0; i < target; i++) {
    const position = (i * (raw.length - 1)) / (target - 1);
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    if (lower === upper) {
      result.push(raw[lower]);
      continue;
    }
    const weight = position - lower;
    result.push(raw[lower] * (1 - weight) + raw[upper] * weight);
  }
  return result;
}
