/**
 * 形态 10 日收益预测运行时推理（纯函数，无 IO）
 *
 * 模型产物由调用方（worker）从磁盘读取并解析后传入 loadForecastModel；
 * 本文件不接触文件系统，可被主进程 / worker / 渲染进程与单测共用。
 *
 * 固定后处理（design D2）：
 * 1. 按 τ 升序单调化五个分位数（保证 p10 ≤ p25 ≤ p50 ≤ p75 ≤ p90），标记是否发生重排
 * 2. 用分位数插值求 winRateFromQuantiles；方向冲突（p50 与 winRate-0.5 符号相反）
 *    或幅值冲突（|winRate - winRateFromQuantiles| > 0.15）时把 winRate / winRateDelta 置 null
 */
import {
  FORECAST_FEATURE_DIM,
  FORECAST_FEATURE_NAMES,
  FORECAST_HORIZON,
  FORECAST_MODEL_VERSION,
  FORECAST_SCHEMA_VERSION,
  FORECAST_WINRATE_CONSISTENCY_TOLERANCE,
  type ForecastHead,
  type ForecastModelArtifact,
  type ForecastPrediction,
  type ForecastUnavailable,
} from './forecastTypes';

/** 校验通过的运行时模型 */
export interface ForecastModel {
  artifact: ForecastModelArtifact;
}

const TAUS = [0.1, 0.25, 0.5, 0.75, 0.9] as const;
const QUANTILE_KEYS = ['p10', 'p25', 'p50', 'p75', 'p90'] as const;
const HEAD_KEYS = [...QUANTILE_KEYS, 'mean', 'winRate'] as const;

function isFiniteNumberArray(value: unknown, length: number): value is number[] {
  return (
    Array.isArray(value) &&
    value.length === length &&
    value.every(item => typeof item === 'number' && Number.isFinite(item))
  );
}

function validateHead(head: unknown, dim: number, kind: 'linear' | 'mlp'): head is ForecastHead {
  if (!head || typeof head !== 'object') return false;
  const h = head as Record<string, unknown>;
  if (h.kind !== kind) return false;
  if (kind === 'linear') {
    return isFiniteNumberArray(h.weight, dim) && typeof h.bias === 'number' && Number.isFinite(h.bias);
  }
  if (!Array.isArray(h.layers) || h.layers.length === 0) return false;
  let inDim = dim;
  for (const layer of h.layers) {
    if (!layer || typeof layer !== 'object') return false;
    const l = layer as Record<string, unknown>;
    if (!Array.isArray(l.weight) || l.weight.length === 0) return false;
    if (!isFiniteNumberArray(l.bias, l.weight.length)) return false;
    if (l.activation !== 'relu' && l.activation !== 'tanh' && l.activation !== 'linear') return false;
    for (const row of l.weight) {
      if (!isFiniteNumberArray(row, inDim)) return false;
    }
    inDim = l.weight.length;
  }
  return inDim === 1;
}

/** 校验并加载模型产物对象 */
export function loadForecastModel(artifact: unknown): ForecastModel | ForecastUnavailable {
  if (!artifact || typeof artifact !== 'object') {
    return { code: 'MODEL_INVALID', reason: '预测模型产物为空或格式错误' };
  }
  const a = artifact as Record<string, unknown>;
  if (a.schemaVersion !== FORECAST_SCHEMA_VERSION) {
    return { code: 'MODEL_INVALID', reason: `预测模型产物版本不兼容（期望 ${FORECAST_SCHEMA_VERSION}）` };
  }
  if (a.modelVersion !== FORECAST_MODEL_VERSION) {
    return { code: 'MODEL_INVALID', reason: '预测模型版本与推理代码不匹配' };
  }
  if (a.featureDim !== FORECAST_FEATURE_DIM) {
    return { code: 'MODEL_INVALID', reason: '预测模型特征维度不匹配' };
  }
  if (
    !Array.isArray(a.featureNames) ||
    a.featureNames.length !== FORECAST_FEATURE_NAMES.length ||
    a.featureNames.some((name, i) => name !== FORECAST_FEATURE_NAMES[i])
  ) {
    return { code: 'MODEL_INVALID', reason: '预测模型特征名或顺序不匹配' };
  }
  if (!isFiniteNumberArray(a.featureMean, FORECAST_FEATURE_DIM) || !isFiniteNumberArray(a.featureStd, FORECAST_FEATURE_DIM)) {
    return { code: 'MODEL_INVALID', reason: '预测模型标准化参数缺失或非法' };
  }
  if (a.featureStd.some(v => v <= 0)) {
    return { code: 'MODEL_INVALID', reason: '预测模型标准化方差必须为正' };
  }
  const kind = a.headStructure;
  if (kind !== 'linear' && kind !== 'mlp') {
    return { code: 'MODEL_INVALID', reason: '预测模型结构标识非法' };
  }
  const heads = a.heads as Record<string, unknown> | undefined;
  if (!heads || typeof heads !== 'object') {
    return { code: 'MODEL_INVALID', reason: '预测模型 HEAD 参数缺失' };
  }
  for (const key of HEAD_KEYS) {
    if (!validateHead(heads[key], FORECAST_FEATURE_DIM, kind)) {
      return { code: 'MODEL_INVALID', reason: `预测模型 HEAD ${key} 参数非法` };
    }
  }
  if (!Array.isArray(a.supportedWindowLengths) || a.supportedWindowLengths.length === 0) {
    return { code: 'MODEL_INVALID', reason: '预测模型未声明支持的窗口长度' };
  }
  return { artifact: artifact as unknown as ForecastModelArtifact };
}

function activate(value: number, activation: 'relu' | 'tanh' | 'linear'): number {
  if (activation === 'relu') return Math.max(0, value);
  if (activation === 'tanh') return Math.tanh(value);
  return value;
}

/** 单个 HEAD 前向计算，输出标量 */
function runHead(head: ForecastHead, standardized: readonly number[]): number {
  if (head.kind === 'linear') {
    const weight = head.weight ?? [];
    let sum = head.bias ?? 0;
    for (let i = 0; i < standardized.length; i++) {
      sum += weight[i] * standardized[i];
    }
    return sum;
  }
  let current = [...standardized];
  for (const layer of head.layers ?? []) {
    const weight = layer.weight;
    const bias = layer.bias;
    const next: number[] = [];
    for (let row = 0; row < weight.length; row++) {
      let sum = bias[row];
      for (let col = 0; col < current.length; col++) {
        sum += weight[row][col] * current[col];
      }
      next.push(activate(sum, layer.activation));
    }
    current = next;
  }
  return current[0] ?? NaN;
}

/** 用分位数插值估计 P(收益 > 0)（单调分位数，0 界点线性插值并夹到 [0,1]） */
export function winRateFromQuantiles(quantiles: readonly number[]): number {
  const points = TAUS.map((tau, i) => ({ tau, value: quantiles[i] }));
  // 0 落在两个分位点之间时线性插值 F(0)=P(收益<=0)，上涨占比 = 1 - F(0)
  for (let i = 0; i < points.length - 1; i++) {
    const lo = points[i];
    const hi = points[i + 1];
    if (lo.value <= 0 && 0 < hi.value) {
      const ratio = hi.value - lo.value > 0 ? (0 - lo.value) / (hi.value - lo.value) : 0;
      const cdf0 = lo.tau + ratio * (hi.tau - lo.tau);
      return Math.max(0, Math.min(1, 1 - cdf0));
    }
  }
  if (0 <= points[0].value) {
    // 0 不高于 p10：按首段斜率外推
    const slope = points[1].value - points[0].value;
    const cdf0 = slope > 0 ? Math.max(0, points[0].tau - (points[0].value / slope) * (points[1].tau - points[0].tau)) : 0;
    return Math.max(0, Math.min(1, 1 - cdf0));
  }
  if (0 >= points[points.length - 1].value) {
    const last = points[points.length - 1];
    const prev = points[points.length - 2];
    const slope = last.value - prev.value;
    const cdf0 = slope > 0 ? Math.min(1, last.tau + ((0 - last.value) / slope) * (last.tau - prev.tau)) : 1;
    return Math.max(0, Math.min(1, 1 - cdf0));
  }
  return 0.5;
}

/**
 * 推理：标准化 → 前向 → 单调化 → 胜率一致性校验
 *
 * `winRateDelta` 由调用方结合实际检索的 baseline 10 日胜率填入；本函数置 null。
 */
export function predictForecast(
  model: ForecastModel,
  rawFeatures: readonly number[],
  windowLength: number
): ForecastPrediction | ForecastUnavailable {
  const { artifact } = model;
  if (!artifact.supportedWindowLengths.includes(windowLength)) {
    return { code: 'WINDOW_LENGTH_UNSUPPORTED', reason: `当前窗口长度 ${windowLength} 未训练，预测不可用` };
  }
  if (rawFeatures.length !== FORECAST_FEATURE_DIM) {
    return { code: 'MODEL_INVALID', reason: '输入特征维度不匹配' };
  }
  const standardized: number[] = [];
  for (let i = 0; i < FORECAST_FEATURE_DIM; i++) {
    const value = rawFeatures[i];
    if (!Number.isFinite(value)) {
      return { code: 'INVALID_ADJUSTED_DATA', reason: '输入特征包含非有限值' };
    }
    standardized.push((value - artifact.featureMean[i]) / artifact.featureStd[i]);
  }

  const rawQuantiles = QUANTILE_KEYS.map(key => runHead(artifact.heads[key], standardized));
  if (rawQuantiles.some(v => !Number.isFinite(v))) {
    return { code: 'MODEL_INVALID', reason: '分位数 HEAD 输出非有限值' };
  }
  const mean = runHead(artifact.heads.mean, standardized);
  const logit = runHead(artifact.heads.winRate, standardized);
  if (!Number.isFinite(mean) || !Number.isFinite(logit)) {
    return { code: 'MODEL_INVALID', reason: '均值或胜率 HEAD 输出非有限值' };
  }

  // 单调化：按 τ 升序排序五个分位数
  const sorted = [...rawQuantiles].sort((a, b) => a - b);
  const quantilesMonotonicAdjusted = sorted.some((v, i) => v !== rawQuantiles[i]);
  const [p10, p25, p50, p75, p90] = sorted;
  const winRateRaw = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, logit))));
  const wrFromQ = winRateFromQuantiles(sorted);

  // 一致性校验：方向冲突或幅值冲突时胜率不可用
  const directionConflict = (p50 > 0 && winRateRaw < 0.5) || (p50 < 0 && winRateRaw > 0.5);
  const magnitudeConflict = Math.abs(winRateRaw - wrFromQ) > FORECAST_WINRATE_CONSISTENCY_TOLERANCE;
  const winRate = directionConflict || magnitudeConflict ? null : winRateRaw;

  return {
    p10,
    p25,
    p50,
    p75,
    p90,
    median: p50,
    mean,
    winRate,
    winRateDelta: null,
    winRateFromQuantiles: wrFromQ,
    quantilesMonotonicAdjusted,
  };
}

/** 预测目标周期（供展示口径使用） */
export const FORECAST_TARGET_HORIZON = FORECAST_HORIZON;
