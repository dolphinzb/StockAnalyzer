import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: () => 'E:/StockAnalyzer/.tmp-test-home',
  },
}));

vi.mock('electron-log', () => ({
  default: {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  },
}));

import { openMarketDatabase, type MarketDatabase } from '../../../electron/marketDatabase';
import {
  saveIndustryBatch,
  saveSecurities,
  upsertAdjustFactors,
  upsertDailyRaw,
  type MarketDailyRawInput,
  type MarketSecurityInput,
} from '../../../electron/services/marketRepository';
import {
  readPatternSimilarityHits,
  runPatternSimilarity,
} from '../../../electron/services/analysisService';

/** 交易日序列（跳过周末，仅影响日历跨度约束） */
function tradingDates(count: number): string[] {
  const dates: string[] = [];
  let cursor = Date.parse('2020-01-01T00:00:00Z');
  while (dates.length < count) {
    const date = new Date(cursor);
    const weekday = date.getUTCDay();
    if (weekday !== 0 && weekday !== 6) {
      dates.push(date.toISOString().slice(0, 10));
    }
    cursor += 86400000;
  }
  return dates;
}

const DATES = tradingDates(360);

function closesFor(phase: number, amplitude = 3, drift = 0.01): number[] {
  return Array.from({ length: DATES.length }, (_, i) =>
    Math.max(1, 10 + amplitude * Math.sin((i + phase) / 9) + i * drift)
  );
}

/** 写入一只标的的日线与因子（qfq = 1，复权价即原始价） */
function seedStock(
  db: MarketDatabase,
  security: MarketSecurityInput & { industry?: string },
  closes: number[]
): void {
  saveSecurities(db, [security]);
  if (security.industry) {
    saveIndustryBatch(db, [
      { code: security.code, industry: security.industry, source: 'eastmoney-f10', syncedAt: 0 },
    ]);
  }
  const bars: MarketDailyRawInput[] = closes.map((close, index) => {
    const previous = index === 0 ? close : closes[index - 1];
    return {
      tradeDate: DATES[index],
      open: close,
      high: close * 1.01,
      low: close * 0.99,
      close,
      volume: 1000 + index,
      amount: null,
      turnoverRate: null,
      changePercent: (close / previous - 1) * 100,
      changeAmount: close - previous,
      amplitude: null,
    };
  });
  upsertDailyRaw(db, security.code, bars, 'test');
  upsertAdjustFactors(
    db,
    security.code,
    DATES.map(tradeDate => ({ tradeDate, qfqFactor: 1, hfqFactor: 1 })),
    'test'
  );
}

function security(
  code: string,
  name: string,
  exchange: 'SH' | 'SZ' | 'BJ' = 'SH',
  active = true,
  industry?: string
): MarketSecurityInput & { industry?: string } {
  return {
    code,
    exchange,
    name,
    listDate: '2015-01-01',
    delistDate: null,
    isActive: active,
    codeSource: 'manual',
    fetchedAt: 0,
    industry,
  };
}

let db: MarketDatabase;

beforeEach(() => {
  db = openMarketDatabase(':memory:', true);
});

afterEach(() => {
  db.close();
});

describe('runPatternSimilarity 集成', () => {
  function seedPool(): void {
    seedStock(db, security('600000', '甲白酒', 'SH', true, '食品饮料-饮料-白酒'), closesFor(0));
    seedStock(db, security('600519', '乙酿酒', 'SH', true, '食品饮料-饮料-白酒'), closesFor(3));
    seedStock(db, security('000001', '丙银行', 'SZ', true, '银行-国有银行'), closesFor(40));
  }

  it('本股范围只返回自身历史片段', () => {
    seedPool();
    const result = runPatternSimilarity({
      db,
      request: {
        stockCode: '600000',
        windowLength: 20,
        scope: 'stock',
        minShapeSimilarity: 0.3,
        topK: 10,
        horizons: [1, 5],
      },
    });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every(hit => hit.stockCode === '600000')).toBe(true);
    expect(result.diagnostics.scannedStocks).toBe(1);
  });

  it('候选池排除基金与北交所，但保留当前 ST 标的并打标签', () => {
    seedPool();
    seedStock(db, security('510300', '沪深300ETF'), closesFor(10));
    seedStock(db, security('830001', '北证样本', 'BJ'), closesFor(10));
    seedStock(db, security('600002', '*ST样本'), closesFor(10), 'SH', false);

    const result = runPatternSimilarity({
      db,
      request: {
        stockCode: '600000',
        windowLength: 20,
        scope: 'market',
        minShapeSimilarity: 0.2,
        topK: 0,
        horizons: [1, 5],
      },
    });
    expect(result.diagnostics.excludedFund).toBe(1);
    expect(result.diagnostics.excludedBj).toBe(1);
    // 不再按 ST 过滤：诊断里也没有 excludedSt 字段
    expect('excludedSt' in result.diagnostics).toBe(false);
    expect(result.diagnostics.scannedStocks).toBe(4);

    const codes = new Set(result.hits.map(hit => hit.stockCode));
    expect(codes.has('510300')).toBe(false);
    expect(codes.has('830001')).toBe(false);
    expect(codes.has('600002')).toBe(true);
    // 当前 ST 的命中带标签，但不被排除
    const stHit = result.hits.find(hit => hit.stockCode === '600002');
    expect(stHit?.context.isSt).toBe(true);
  });

  it('结果中不再包含超额收益与市场基准字段', () => {
    seedPool();
    const result = runPatternSimilarity({
      db,
      request: { stockCode: '600000', windowLength: 20, scope: 'market', topK: 0, horizons: [1, 5] },
    });
    expect('benchmarks' in result).toBe(false);
    expect(result.aggregate.every(stat => !('excessMean' in stat))).toBe(true);
    expect(result.hits.every(hit => !('excessReturns' in hit))).toBe(true);
  });

  it('命中只按 score 降序，行业分组不改变顺序', () => {
    seedPool();
    const result = runPatternSimilarity({
      db,
      request: {
        stockCode: '600000',
        windowLength: 20,
        scope: 'market',
        minShapeSimilarity: 0.2,
        topK: 0,
        horizons: [1, 5],
      },
    });

    expect(result.hits.length).toBeGreaterThan(0);
    const scores = result.hits.map(hit => hit.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    // 行业只体现在标记与对照表里，不带排名分
    expect(result.hits.every(hit => !('rankScore' in hit))).toBe(true);
    expect(result.hits.some(hit => hit.industryPeer)).toBe(true);
    expect(result.industryComparison).toHaveLength(2);
  });

  it('命中集行业构成与分组对照样本数一致', () => {
    seedStock(db, security('600000', '甲白酒', 'SH', true, '食品饮料-饮料-白酒'), closesFor(0));
    seedStock(db, security('600519', '乙调味', 'SH', true, '食品饮料-食品-调味品'), closesFor(3));
    // 无行业数据的标的：不得被判为同行业，也不被排除
    seedStock(db, security('000001', '丙银行'), closesFor(40), 'SZ');

    const result = runPatternSimilarity({
      db,
      request: {
        stockCode: '600000',
        windowLength: 20,
        scope: 'market',
        minShapeSimilarity: 0.2,
        // 首页只返回 50 条，这里显式放宽以覆盖全量命中
        topK: 1000,
        horizons: [1],
      },
    });
    // 首页只含 50 条，行业构成以诊断计数（全量）为准
    const missing = result.hits.filter(hit => hit.industry === null);
    const peer = result.hits.filter(hit => hit.industryPeer);
    expect(peer.length).toBeGreaterThan(0);
    expect(missing.length).toBeGreaterThan(0);
    expect(missing.every(hit => hit.industryPeer === false)).toBe(true);
    const sameTotal = result.diagnostics.hitsSameIndustry;
    const missingTotal = result.diagnostics.hitsMissingIndustry;
    expect(sameTotal).toBeGreaterThan(0);
    expect(missingTotal).toBeGreaterThan(0);
    expect(sameTotal + result.diagnostics.hitsOtherIndustry + missingTotal).toBe(result.totalHits);
    // 分组对照的样本数应等于对应命中总数（行业缺失计入非同行业组）
    expect(result.industryComparison[0].sameIndustry.sampleSize).toBe(sameTotal);
    expect(result.industryComparison[0].otherIndustry.sampleSize).toBe(
      result.totalHits - sameTotal
    );
  });

  it('当前标的无行业时无法分组并给出告警', () => {
    seedStock(db, security('600000', '甲无行业'), closesFor(0));
    seedStock(db, security('600519', '乙酿酒'), closesFor(3));
    const result = runPatternSimilarity({
      db,
      request: {
        stockCode: '600000',
        windowLength: 20,
        scope: 'market',
        minShapeSimilarity: 0.2,
        topK: 20,
        horizons: [1],
      },
    });
    expect(result.current.industry).toBeNull();
    expect(result.warnings.some(warning => warning.includes('无法按同行业分组'))).toBe(true);
    expect(result.hits.every(hit => hit.industryPeer === false)).toBe(true);
    expect(result.industryComparison[0].sameIndustry.sampleSize).toBe(0);
  });

  it('相同参数两次调用的基线样本完全一致，进度百分比单调不减', () => {
    seedPool();
    const progress: number[] = [];
    const request = {
      stockCode: '600000',
      windowLength: 20,
      scope: 'market' as const,
      minShapeSimilarity: 0.2,
      topK: 20,
      horizons: [1, 5],
    };
    const first = runPatternSimilarity({
      db,
      request,
      onProgress: event => progress.push(event.percent),
    });
    const second = runPatternSimilarity({ db, request });

    expect(first.baseline.sampleSize).toBe(second.baseline.sampleSize);
    expect(first.baseline.sampleSize).toBeGreaterThan(0);
    expect(first.baseline.sampling).toEqual(second.baseline.sampling);
    for (let i = 1; i < progress.length; i++) {
      expect(progress[i]).toBeGreaterThanOrEqual(progress[i - 1]);
    }
  });

  it('取消后返回已完成部分并标记截断', () => {
    seedPool();
    let calls = 0;
    const result = runPatternSimilarity({
      db,
      request: {
        stockCode: '600000',
        windowLength: 20,
        scope: 'market',
        minShapeSimilarity: 0.2,
        topK: 20,
        horizons: [1],
      },
      shouldCancel: () => {
        calls += 1;
        return calls > 2;
      },
    });
    expect(result.diagnostics.truncated).toBe(true);
    expect(result.warnings.some(warning => warning.includes('已取消'))).toBe(true);
  });

  it('默认不截断：命中总数就是全部命中，且分页可读到全部', () => {
    seedPool();
    const result = runPatternSimilarity({
      db,
      request: {
        stockCode: '600000',
        windowLength: 20,
        scope: 'stock',
        minShapeSimilarity: 0,
        topK: 0,
        horizons: [1, 5, 10],
      },
    });

    expect(result.diagnostics.truncated).toBe(false);
    // 每股 Top-20 上限已移除，全部合法窗口都可成为命中
    expect(result.totalHits).toBeGreaterThan(20);
    expect(result.hits.length).toBe(Math.min(result.hitPageSize, result.totalHits));

    const first = readPatternSimilarityHits({
      query: { requestId: result.request.requestId, offset: 0, limit: 10 },
    });
    const second = readPatternSimilarityHits({
      query: { requestId: result.request.requestId, offset: 10, limit: 10 },
    });

    expect(first.total).toBe(result.totalHits);
    expect(first.items).toHaveLength(10);
    expect(second.items).toHaveLength(10);
    // 分页不重复、不改变排序与分数
    expect(second.items[0].startDate).not.toBe(first.items[0].startDate);
    expect(first.items[0].score).toBeCloseTo(result.hits[0].score, 12);
    // 路径按页生成（可用数据足够时为固定 20 点，尾声数据不足则为空数组）
    expect(first.items.every(hit => hit.path.length === 20 || hit.path.length === 0)).toBe(true);
    expect(first.items.some(hit => hit.path.length === 20)).toBe(true);
  });

  it('显式 topK 截断时保留截断前总数并标记', () => {
    seedPool();
    const result = runPatternSimilarity({
      db,
      request: {
        stockCode: '600000',
        windowLength: 20,
        scope: 'stock',
        minShapeSimilarity: 0,
        topK: 10,
        horizons: [1],
      },
    });
    expect(result.hits).toHaveLength(10);
    expect(result.totalHits).toBeGreaterThan(10);
    expect(result.diagnostics.truncated).toBe(true);
    expect(result.warnings.some(warning => warning.includes('已截断'))).toBe(true);
  });

  it('分页请求的 requestId 失效时抛出可读错误', () => {
    seedPool();
    const result = runPatternSimilarity({
      db,
      request: { stockCode: '600000', windowLength: 20, scope: 'stock', topK: 0, horizons: [1] },
    });
    expect(() =>
      readPatternSimilarityHits({
        query: { requestId: `${result.request.requestId}-stale`, offset: 0, limit: 10 },
      })
    ).toThrow(/已失效/);
  });

  it('当前标的复权序列缺失或窗口不足时抛出可读错误', () => {
    seedPool();
    expect(() =>
      runPatternSimilarity({
        db,
        request: { stockCode: '999999', windowLength: 20, horizons: [1] },
      })
    ).toThrow(/前复权行情数据/);

    expect(() =>
      runPatternSimilarity({
        db,
        request: { stockCode: '600000', windowLength: 400, horizons: [1] },
      })
    ).toThrow(/K 线不足/);
  });

  it('形状门槛不被行业分组绕过', () => {
    seedPool();
    const strict = runPatternSimilarity({
      db,
      request: {
        stockCode: '600000',
        windowLength: 20,
        scope: 'market',
        minShapeSimilarity: 0.99,
        topK: 20,
        horizons: [1],
      },
    });
    expect(strict.hits.every(hit => hit.shapeSimilarity >= 0.99)).toBe(true);
  });

  describe('10 日收益预测集成', () => {
    const bias = (v: number) => ({ kind: 'linear' as const, weight: Array(30).fill(0), bias: v });
    const zero = () => bias(0);
    const artifact = {
      schemaVersion: 1,
      modelVersion: 'pattern-return-forecast.v1',
      featureDim: 30,
      featureNames: [
        'shape_z_0', 'shape_z_1', 'shape_z_2', 'shape_z_3', 'shape_z_4',
        'shape_z_5', 'shape_z_6', 'shape_z_7', 'shape_z_8',
        'shape_slope_0', 'shape_slope_1', 'shape_slope_2', 'shape_slope_3',
        'window_return', 'max_drawdown', 'volatility', 'avg_amplitude',
        'volume_ratio', 'avg_close_position',
        'trend_up', 'trend_down', 'trend_flat',
        'vol_low', 'vol_mid', 'vol_high',
        'volume_shrink', 'volume_normal', 'volume_expand',
        'dist_to_60d_high', 'dist_to_60d_low',
      ],
      featureMean: Array(30).fill(0),
      featureStd: Array(30).fill(1),
      headStructure: 'linear',
      heads: {
        p10: bias(-0.05), p25: bias(-0.02), p50: bias(0.01),
        p75: bias(0.04), p90: bias(0.08), mean: bias(0.02),
        winRate: bias(Math.log(0.6 / 0.4)),
      },
      supportedWindowLengths: [10, 20, 40],
      trainedRange: { start: '1990-12-19', end: '2026-12-22' },
      trainedUntil: '2026-12-22',
      evalSummary: {
        evalStart: '2023-01-01', evalEnd: '2026-12-22', weeklyBlockCount: 100,
        pinballLossInterval: [0.02, 0.03], winRateLiftInterval: null,
        byWindowLength: [], trainingBaselineWinRate: null, caveat: '描述性统计',
      },
    };

    it('预测结果与本次检索 baseline 的 10 日胜率严格一致', () => {
      seedPool();
      const result = runPatternSimilarity({
        db,
        request: { stockCode: '600000', windowLength: 20, scope: 'market', horizons: [1, 10] },
        forecastArtifact: artifact,
      });
      expect(result.forecast?.available).toBe(true);
      const p = result.forecast?.prediction;
      expect(p).toBeTruthy();
      const baseline10 = result.baseline.overall.find(stat => stat.horizon === 10);
      expect(p?.winRateDelta).toBeCloseTo((p?.winRate ?? 0) - (baseline10?.winRate ?? 0), 10);
      expect(result.forecast?.modelVersion).toBe('pattern-return-forecast.v1');
      expect(result.forecast?.trainedUntil).toBe('2026-12-22');
    });

    it('horizons 不含 10 时胜率差为 null，预测胜率本身照常展示', () => {
      seedPool();
      const result = runPatternSimilarity({
        db,
        request: { stockCode: '600000', windowLength: 20, scope: 'market', horizons: [1, 5] },
        forecastArtifact: artifact,
      });
      expect(result.forecast?.available).toBe(true);
      expect(result.forecast?.prediction?.winRate).not.toBeNull();
      expect(result.forecast?.prediction?.winRateDelta).toBeNull();
    });

    it('窗口长度未训练时预测降级，但检索与统计照常返回', () => {
      seedPool();
      const result = runPatternSimilarity({
        db,
        request: { stockCode: '600000', windowLength: 20, scope: 'market', horizons: [1, 10] },
        forecastArtifact: { ...artifact, supportedWindowLengths: [10, 40] },
      });
      expect(result.forecast?.available).toBe(false);
      expect(result.forecast?.unavailable?.code).toBe('WINDOW_LENGTH_UNSUPPORTED');
      expect(result.totalHits).toBeGreaterThan(0);
      expect(result.warnings.some(w => w.includes('预测不可用'))).toBe(true);
    });

    it('模型产物缺失时预测降级，不改变命中与统计', () => {
      seedPool();
      const result = runPatternSimilarity({
        db,
        request: { stockCode: '600000', windowLength: 20, scope: 'market', horizons: [1, 10] },
        forecastArtifact: { schemaVersion: 999 },
      });
      expect(result.forecast?.available).toBe(false);
      expect(result.forecast?.unavailable?.code).toBe('MODEL_INVALID');
      expect(result.totalHits).toBeGreaterThan(0);
    });

    it('同参数两次检索预测结果完全一致', () => {
      seedPool();
      const req = { stockCode: '600000', windowLength: 20, scope: 'market' as const, horizons: [1, 10] };
      const first = runPatternSimilarity({ db, request: req, forecastArtifact: artifact });
      const second = runPatternSimilarity({ db, request: req, forecastArtifact: artifact });
      expect(first.forecast?.prediction).toEqual(second.forecast?.prediction);
    });
  });
});
