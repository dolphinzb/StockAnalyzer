import { describe, expect, it } from 'vitest';

import {
  aggregateByCondition,
  aggregateHits,
  classifyMarketRegime,
  classifyTrend,
  classifyVolatility,
  classifyVolume,
} from '../../../shared/analysis/context';
import type { SimilarityBar } from '../../../shared/analysis/similarity';
import type { SimilarityHit, TrendBucket, VolatilityBucket, VolumeBucket } from '../../../shared/types';

function makeBars(closes: number[], volumes?: number[]): SimilarityBar[] {
  return closes.map((close, index) => ({
    tradeDate: new Date(Date.parse('2020-01-01T00:00:00Z') + index * 86400000).toISOString().slice(0, 10),
    close,
    high: close * 1.01,
    low: close * 0.99,
    volume: volumes?.[index] ?? 1000,
  }));
}

/** 构造一条命中（只填分层与统计需要的字段） */
function makeHit(
  options: {
    trend: TrendBucket;
    volatility: VolatilityBucket;
    volume: VolumeBucket;
    marketRegime: 'strong' | 'weak';
    returns: Array<number | null>;
    score?: number;
    industryPeer?: boolean;
  }
): SimilarityHit {
  return {
    stockCode: '600000',
    stockName: '测试',
    startDate: '2020-01-01',
    endDate: '2020-01-20',
    score: options.score ?? 0.8,
    shapeSimilarity: 0.8,
    amplitudeDiff: 0,
    volatilityDiff: 0,
    industry: null,
    industryPeer: options.industryPeer ?? false,
    context: {
      trend: options.trend,
      volatility: options.volatility,
      volume: options.volume,
      marketRegime: options.marketRegime,
      isSt: false,
    },
    forwardReturns: options.returns,
    path: [],
    mfe: 0.1,
    mae: -0.05,
    mfeDay: 3,
    maeDay: 1,
  };
}

describe('classifyTrend', () => {
  it('MA20 明显上行判为 up', () => {
    const closes = Array.from({ length: 120 }, (_, i) => 10 * Math.pow(1.004, i));
    expect(classifyTrend(makeBars(closes), 100)).toBe('up');
  });

  it('MA20 明显下行判为 down', () => {
    const closes = Array.from({ length: 120 }, (_, i) => 10 * Math.pow(0.996, i));
    expect(classifyTrend(makeBars(closes), 100)).toBe('down');
  });

  it('横盘判为 flat', () => {
    const closes = Array.from({ length: 120 }, (_, i) => 10 + (i % 2 === 0 ? 0.01 : -0.01));
    expect(classifyTrend(makeBars(closes), 100)).toBe('flat');
  });

  it('历史不足时退化为 flat，不猜测', () => {
    expect(classifyTrend(makeBars([10, 10.1, 10.2]), 2)).toBe('flat');
  });
});

describe('classifyVolatility 与 classifyVolume', () => {
  it('日收益标准差落在低/中/高三个档', () => {
    // 直接由日收益率序列生成价格，保证标准差可控：0.4% / 2.5% / 6%
    const fromReturns = (rates: number[]): number[] => {
      const closes = [10];
      for (const rate of rates) {
        closes.push(closes[closes.length - 1] * (1 + rate));
      }
      return closes;
    };
    const alternating = (amplitude: number): number[] =>
      Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? amplitude : -amplitude));

    expect(classifyVolatility(fromReturns(alternating(0.004)))).toBe('low');
    expect(classifyVolatility(fromReturns(alternating(0.025)))).toBe('mid');
    expect(classifyVolatility(fromReturns(alternating(0.06)))).toBe('high');
  });

  it('量能按窗口均量与前 60 日均量之比分档', () => {
    const base = Array.from({ length: 100 }, () => 10);
    const shrinkVolumes = Array.from({ length: 100 }, (_, i) => (i >= 80 ? 500 : 1000));
    const expandVolumes = Array.from({ length: 100 }, (_, i) => (i >= 80 ? 2000 : 1000));
    const normalVolumes = Array.from({ length: 100 }, (_, i) => (i >= 80 ? 1000 : 1000));

    expect(classifyVolume(makeBars(base, shrinkVolumes), 80, 99)).toBe('shrink');
    expect(classifyVolume(makeBars(base, expandVolumes), 80, 99)).toBe('expand');
    expect(classifyVolume(makeBars(base, normalVolumes), 80, 99)).toBe('normal');
  });

  it('量能缺失不当作缩量', () => {
    const bars: SimilarityBar[] = makeBars(Array.from({ length: 100 }, () => 10)).map(bar => ({
      ...bar,
      volume: null,
    }));
    expect(classifyVolume(bars, 80, 99)).toBe('normal');
  });

  it('市场环境由同期基准累计收益的符号决定，缺失按弱市归档', () => {
    expect(classifyMarketRegime(0.03)).toBe('strong');
    expect(classifyMarketRegime(-0.01)).toBe('weak');
    expect(classifyMarketRegime(null)).toBe('weak');
  });
});

describe('aggregateByCondition', () => {
  const horizons = [1, 5];

  it('按桶独立统计，空桶不输出', () => {
    const hits = [
      makeHit({ trend: 'up', volatility: 'mid', volume: 'normal', marketRegime: 'strong', returns: [0.01, 0.02] }),
      makeHit({ trend: 'up', volatility: 'mid', volume: 'normal', marketRegime: 'strong', returns: [0.03, 0.04] }),
      makeHit({ trend: 'down', volatility: 'high', volume: 'shrink', marketRegime: 'weak', returns: [-0.01, -0.02] }),
    ];
    const groups = aggregateByCondition(hits, 'trend', horizons);
    expect(groups.map(group => group.bucket)).toEqual(['up', 'down']);
    expect(groups[0].stats[0].sampleSize).toBe(2);
    expect(groups[0].stats[0].horizon).toBe(1);
    expect(groups[0].stats[1].horizon).toBe(5);
  });

  it('桶内样本不足 10 个时给出 insufficientSample 且不填结论', () => {
    const hits = Array.from({ length: 4 }, () =>
      makeHit({ trend: 'up', volatility: 'low', volume: 'normal', marketRegime: 'strong', returns: [0.01, 0.02] })
    );
    const [group] = aggregateByCondition(hits, 'trend', horizons);
    expect(group.stats[0].sampleSize).toBe(4);
    expect(group.stats[0].insufficientSample).toBe(true);
    expect(group.stats[0].mean).toBeNull();
    expect(group.stats[0].winRate).toBeNull();
  });

  it('总体统计同时给出 MFE/MAE 均值', () => {
    const hits = Array.from({ length: 12 }, () =>
      makeHit({ trend: 'flat', volatility: 'low', volume: 'normal', marketRegime: 'strong', returns: [0.01, 0.02] })
    );
    const stats = aggregateHits(hits, horizons);
    expect(stats[0].mfe).toBeCloseTo(0.1, 10);
    expect(stats[0].mae).toBeCloseTo(-0.05, 10);
    expect(stats[0].mfeDay).toBeCloseTo(3, 10);
  });
});
