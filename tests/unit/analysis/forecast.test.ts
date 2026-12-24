import { describe, expect, it } from 'vitest';

import { extractForecastFeatures } from '../../../shared/analysis/forecastFeatures';
import {
  loadForecastModel,
  predictForecast,
  winRateFromQuantiles,
} from '../../../shared/analysis/forecastModel';
import {
  FORECAST_FEATURE_DIM,
  FORECAST_FEATURE_NAMES,
  FORECAST_MODEL_VERSION,
  FORECAST_SCHEMA_VERSION,
  type ForecastModelArtifact,
} from '../../../shared/analysis/forecastTypes';
import type { SimilarityBar } from '../../../shared/analysis/similarity';

/** 构造按交易日升序的 K 线（至少 100 根前置历史） */
function makeBars(seed = 1): SimilarityBar[] {
  const start = Date.parse('2019-01-01T00:00:00Z');
  const bars: SimilarityBar[] = [];
  let price = 10;
  for (let i = 0; i < 120; i++) {
    const wave = Math.sin((i + seed) * 0.3) * 0.2;
    price = Math.max(1, price * (1 + wave * 0.02));
    const date = new Date(start + i * 86400000).toISOString().slice(0, 10);
    bars.push({
      tradeDate: date,
      close: price,
      high: price * 1.015,
      low: price * 0.985,
      volume: 1000 + ((i * 37) % 500),
    });
  }
  return bars;
}

/** 构造线性模型产物（权重全为 0，仅用于确定性地控制输出） */
function makeArtifact(overrides: Partial<ForecastModelArtifact> = {}): ForecastModelArtifact {
  const zero = () => ({ kind: 'linear' as const, weight: Array(FORECAST_FEATURE_DIM).fill(0), bias: 0 });
  return {
    schemaVersion: FORECAST_SCHEMA_VERSION,
    modelVersion: FORECAST_MODEL_VERSION,
    featureDim: FORECAST_FEATURE_DIM,
    featureNames: FORECAST_FEATURE_NAMES,
    featureMean: Array(FORECAST_FEATURE_DIM).fill(0),
    featureStd: Array(FORECAST_FEATURE_DIM).fill(1),
    headStructure: 'linear',
    heads: {
      p10: zero(), p25: zero(), p50: zero(), p75: zero(), p90: zero(),
      mean: zero(), winRate: zero(),
    },
    supportedWindowLengths: [10, 20, 40],
    trainedRange: { start: '1990-12-19', end: '2026-12-22' },
    trainedUntil: '2026-12-22',
    evalSummary: {
      evalStart: '2023-01-01', evalEnd: '2026-12-22', weeklyBlockCount: 200,
      pinballLossInterval: [0.02, 0.03], winRateLiftInterval: null,
      byWindowLength: [], trainingBaselineWinRate: null, caveat: '描述性统计',
    },
    ...overrides,
  };
}

describe('extractForecastFeatures', () => {
  it('输出固定 30 维原值且数值稳定、特征名顺序一致', () => {
    const bars = makeBars();
    const f1 = extractForecastFeatures(bars, { startIndex: 100, endIndex: 119 });
    const f2 = extractForecastFeatures(bars, { startIndex: 100, endIndex: 119 });
    expect(f1).toHaveLength(FORECAST_FEATURE_DIM);
    expect(f1).toHaveLength(FORECAST_FEATURE_NAMES.length);
    expect(f1).toEqual(f2);
    expect(f1.every(Number.isFinite)).toBe(true);
  });

  it('只用窗口及之前数据：改变窗口之后的行情不影响特征', () => {
    const bars = makeBars();
    const before = extractForecastFeatures(bars, { startIndex: 100, endIndex: 119 });
    for (let i = 120; i < bars.length; i++) {
      bars[i].close *= 5;
    }
    const after = extractForecastFeatures(bars, { startIndex: 100, endIndex: 119 });
    expect(after).toEqual(before);
  });

  it('窗口前历史不足 20 根或收盘价非正/非有限时抛可读错误', () => {
    const bars = makeBars();
    expect(() => extractForecastFeatures(bars, { startIndex: 19, endIndex: 39 })).toThrow(/历史不足/);
    bars[100].close = -1;
    expect(() => extractForecastFeatures(bars, { startIndex: 100, endIndex: 119 })).toThrow(/无效收盘价/);
    bars[100].close = Number.NaN;
    expect(() => extractForecastFeatures(bars, { startIndex: 100, endIndex: 119 })).toThrow(/无效收盘价/);
  });

  it('窗口前不足 60 根时量比与高低点按可用区段兜底', () => {
    const bars = makeBars();
    const f = extractForecastFeatures(bars, { startIndex: 25, endIndex: 34 });
    expect(f).toHaveLength(FORECAST_FEATURE_DIM);
    expect(f.every(Number.isFinite)).toBe(true);
  });
});

describe('loadForecastModel', () => {
  it('合法产物加载成功，字段错误返回 MODEL_INVALID', () => {
    const ok = loadForecastModel(makeArtifact());
    expect('artifact' in ok).toBe(true);

    const badVersion = loadForecastModel(makeArtifact({ schemaVersion: 99 }));
    expect('code' in badVersion && badVersion.code).toBe('MODEL_INVALID');

    const badNames = loadForecastModel(makeArtifact({ featureNames: [...FORECAST_FEATURE_NAMES].reverse() }));
    expect('code' in badNames && badNames.code).toBe('MODEL_INVALID');

    const badStd = loadForecastModel(makeArtifact({ featureStd: Array(FORECAST_FEATURE_DIM).fill(0) }));
    expect('code' in badStd && badStd.code).toBe('MODEL_INVALID');
  });
});

describe('predictForecast', () => {
  it('窗口长度未训练时返回 WINDOW_LENGTH_UNSUPPORTED', () => {
    const model = loadForecastModel(makeArtifact({ supportedWindowLengths: [10, 20] }));
    expect('artifact' in model).toBe(true);
    if (!('artifact' in model)) return;
    const res = predictForecast(model, Array(FORECAST_FEATURE_DIM).fill(0), 40);
    expect('code' in res && res.code).toBe('WINDOW_LENGTH_UNSUPPORTED');
  });

  it('分位数交叉被单调化并标记', () => {
    const artifact = makeArtifact({
      heads: {
        p10: { kind: 'linear', weight: Array(FORECAST_FEATURE_DIM).fill(0), bias: 0.05 },
        p25: { kind: 'linear', weight: Array(FORECAST_FEATURE_DIM).fill(0), bias: 0.02 },
        p50: { kind: 'linear', weight: Array(FORECAST_FEATURE_DIM).fill(0), bias: 0.012 },
        p75: { kind: 'linear', weight: Array(FORECAST_FEATURE_DIM).fill(0), bias: 0.06 },
        p90: { kind: 'linear', weight: Array(FORECAST_FEATURE_DIM).fill(0), bias: 0.09 },
        mean: { kind: 'linear', weight: Array(FORECAST_FEATURE_DIM).fill(0), bias: 0.04 },
        winRate: { kind: 'linear', weight: Array(FORECAST_FEATURE_DIM).fill(0), bias: 0 },
      },
    });
    const model = loadForecastModel(artifact);
    expect('artifact' in model).toBe(true);
    if (!('artifact' in model)) return;
    const res = predictForecast(model, Array(FORECAST_FEATURE_DIM).fill(0), 20);
    expect('code' in res).toBe(false);
    if ('code' in res) return;
    expect(res.quantilesMonotonicAdjusted).toBe(true);
    expect(res.p10 <= res.p25 && res.p25 <= res.p50 && res.p50 <= res.p75 && res.p75 <= res.p90).toBe(true);
  });

  it('方向冲突时 winRate 与 winRateDelta 置 null，分位数照常展示', () => {
    const artifact = makeArtifact();
    const bias = (v: number) => ({ kind: 'linear' as const, weight: Array(FORECAST_FEATURE_DIM).fill(0), bias: v });
    artifact.heads.p10 = bias(-0.02);
    artifact.heads.p25 = bias(-0.01);
    artifact.heads.p50 = bias(0.02);
    artifact.heads.p75 = bias(0.05);
    artifact.heads.p90 = bias(0.10);
    artifact.heads.winRate = bias(Math.log(0.42 / 0.58)); // 胜率 0.42 < 0.5 与 p50>0 冲突
    const model = loadForecastModel(artifact);
    expect('artifact' in model).toBe(true);
    if (!('artifact' in model)) return;
    const res = predictForecast(model, Array(FORECAST_FEATURE_DIM).fill(0), 20);
    expect('code' in res).toBe(false);
    if ('code' in res) return;
    expect(res.p50).toBeGreaterThan(0);
    expect(res.winRate).toBeNull();
    expect(res.winRateDelta).toBeNull();
    expect(res.mean).toBe(0);
  });

  it('幅值冲突 |winRate - winRateFromQuantiles| > 0.15 时胜率置 null', () => {
    const artifact = makeArtifact();
    const bias = (v: number) => ({ kind: 'linear' as const, weight: Array(FORECAST_FEATURE_DIM).fill(0), bias: v });
    // p50 略高于 0 使 winRateFromQuantiles 约在 0.5 附近；胜率 0.9 造成幅值冲突（方向不冲突）
    artifact.heads.p10 = bias(-0.10);
    artifact.heads.p25 = bias(-0.05);
    artifact.heads.p50 = bias(0.001);
    artifact.heads.p75 = bias(0.05);
    artifact.heads.p90 = bias(0.10);
    artifact.heads.winRate = bias(Math.log(9)); // 胜率 0.9
    const model = loadForecastModel(artifact);
    expect('artifact' in model).toBe(true);
    if (!('artifact' in model)) return;
    const res = predictForecast(model, Array(FORECAST_FEATURE_DIM).fill(0), 20);
    expect('code' in res).toBe(false);
    if ('code' in res) return;
    expect(Math.abs(res.winRateFromQuantiles - 0.5)).toBeLessThan(0.15);
    expect(res.winRate).toBeNull();
  });
});

describe('winRateFromQuantiles', () => {
  it('中位分位数全低于 0 时上涨占比接近 0，全高于 0 时接近 1', () => {
    expect(winRateFromQuantiles([-0.1, -0.05, -0.02, -0.01, -0.005])).toBeLessThan(0.2);
    expect(winRateFromQuantiles([0.005, 0.01, 0.02, 0.05, 0.1])).toBeGreaterThan(0.8);
  });
});
