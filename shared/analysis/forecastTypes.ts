/**
 * 形态 10 日收益预测契约（纯类型与常量，无 IO）
 *
 * 训练导出、模型产物与运行时推理共用本文件，保证特征顺序与版本口径唯一。
 */

/** 预测特征固定维度 */
export const FORECAST_FEATURE_DIM = 30;
/** 预测目标周期（交易日），固定 10，与请求的 horizons 解耦 */
export const FORECAST_HORIZON = 10;
/** 产物格式版本（推理代码只接受该版本） */
export const FORECAST_SCHEMA_VERSION = 1;
/** 模型版本标识（与产物文件名对应） */
export const FORECAST_MODEL_VERSION = 'pattern-return-forecast.v1';
/** 特征窗口之前所需的最小历史根数（不足则预测不可用） */
export const FORECAST_MIN_PRIOR_BARS = 20;
/** 特征窗口之前用于量比与高低点的完整历史根数（不足则降级兜底） */
export const FORECAST_FULL_PRIOR_BARS = 60;
/** 胜率与分位数一致性校验的幅值阈值 */
export const FORECAST_WINRATE_CONSISTENCY_TOLERANCE = 0.15;

/** 30 维特征名与顺序（训练导出、产物校验、单测共用唯一来源） */
export const FORECAST_FEATURE_NAMES = [
  // 形状：窗口收盘价等距重采样到 9 点后 Z-normalize
  'shape_z_0', 'shape_z_1', 'shape_z_2', 'shape_z_3', 'shape_z_4',
  'shape_z_5', 'shape_z_6', 'shape_z_7', 'shape_z_8',
  // 形状：等分 4 段的线性斜率（对 Z-normalize 后序列做最小二乘）
  'shape_slope_0', 'shape_slope_1', 'shape_slope_2', 'shape_slope_3',
  // 形状：窗口累计收益、窗口内最大回撤（相对窗口首根）
  'window_return', 'max_drawdown',
  // 波动量价
  'volatility', 'avg_amplitude', 'volume_ratio', 'avg_close_position',
  // 上下文：趋势 / 波动率 / 量能 one-hot
  'trend_up', 'trend_down', 'trend_flat',
  'vol_low', 'vol_mid', 'vol_high',
  'volume_shrink', 'volume_normal', 'volume_expand',
  // 上下文：距 60 日高 / 低点位置
  'dist_to_60d_high', 'dist_to_60d_low',
] as const;

/** 预测不可用原因码 */
export type ForecastUnavailableCode =
  | 'MODEL_MISSING'
  | 'MODEL_INVALID'
  | 'WINDOW_LENGTH_UNSUPPORTED'
  | 'INSUFFICIENT_HISTORY'
  | 'INVALID_ADJUSTED_DATA';

/** 单个预测 HEAD 的参数（线性或浅层 MLP） */
export interface ForecastMlpLayer {
  /** [out][in] */
  weight: number[][];
  /** [out] */
  bias: number[];
  activation: 'relu' | 'tanh' | 'linear';
}

export interface ForecastHead {
  kind: 'linear' | 'mlp';
  /** linear: 长度等于特征维度 */
  weight?: number[];
  bias?: number;
  /** mlp: 逐层参数 */
  layers?: ForecastMlpLayer[];
}

/** 按窗口长度分组的样本外评估摘要 */
export interface ForecastEvalByWindowLength {
  windowLength: number;
  sampleSize: number;
  /** 五个分位数的加权 pinball loss */
  pinballLoss: number;
  /** 均值 HEAD 的 MAE */
  meanMae: number;
  /** 各分位数经验覆盖率（与 τ 的偏差，用于判断校准） */
  quantileCoverage: Record<'p10' | 'p25' | 'p50' | 'p75' | 'p90', number>;
  /** 预测胜率相对无条件基线胜率的提升 */
  winRateLift: number | null;
}

/** 样本外评估摘要（写入产物，页面提供入口） */
export interface ForecastEvalSummary {
  /** 用于模型选择与超参评估的样本外区间 */
  evalStart: string;
  evalEnd: string;
  /** 按周时间块 bootstrap 估计的区间（描述性统计） */
  weeklyBlockCount: number;
  pinballLossInterval: [number, number] | null;
  winRateLiftInterval: [number, number] | null;
  byWindowLength: ForecastEvalByWindowLength[];
  /** 训练期基线参考胜率（仅评估追溯，不作为页面展示基线） */
  trainingBaselineWinRate: number | null;
  /** 前视局限披露 */
  caveat: string;
}

/** 模型产物（JSON 文件解析后的结构） */
export interface ForecastModelArtifact {
  schemaVersion: number;
  modelVersion: string;
  featureDim: number;
  featureNames: readonly string[];
  /** 标准化均值/方差（长度等于特征维度） */
  featureMean: number[];
  featureStd: number[];
  headStructure: 'linear' | 'mlp';
  heads: {
    p10: ForecastHead;
    p25: ForecastHead;
    p50: ForecastHead;
    p75: ForecastHead;
    p90: ForecastHead;
    mean: ForecastHead;
    winRate: ForecastHead;
  };
  supportedWindowLengths: number[];
  /** 训练区间（全区间重训后的实际训练数据范围） */
  trainedRange: { start: string; end: string };
  /** 训练截止日（与数据最新交易日之差 ≤ 30 自然日） */
  trainedUntil: string;
  evalSummary: ForecastEvalSummary;
}

/** 单个预测结果（分位数已单调化、胜率已通过一致性校验） */
export interface ForecastPrediction {
  p10: number;
  p25: number;
  p50: number;
  p75: number;
  p90: number;
  median: number;
  mean: number;
  /** 胜率模型输出；一致性校验失败时为 null */
  winRate: number | null;
  /** 预测胜率 − 本次检索 baseline 的 10 日胜率；winRate 为 null 或基线不可用时为 null */
  winRateDelta: number | null;
  /** 分位数插值得到的一致性校验值 */
  winRateFromQuantiles: number;
  /** 本次输出是否发生过单调化重排 */
  quantilesMonotonicAdjusted: boolean;
}

/** 预测不可用信息 */
export interface ForecastUnavailable {
  code: ForecastUnavailableCode;
  reason: string;
}

/** 供页面展示的预测结果（含模型出处） */
export interface ForecastResult {
  available: boolean;
  prediction: ForecastPrediction | null;
  unavailable: ForecastUnavailable | null;
  modelVersion: string | null;
  trainedUntil: string | null;
  evalSummary: ForecastEvalSummary | null;
}
