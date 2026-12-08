import { describe, expect, it } from 'vitest';

import {
  BASELINE_MIN_SAMPLE,
  compareIndustryPeers,
  compareToBaseline,
  downsamplePath,
  forwardReturns,
  median,
  mfeMae,
  percentile,
  selectBaselineWindows,
  summarize,
  wilsonInterval,
} from '../../../shared/analysis/forwardReturn';
import type { SimilarityBar } from '../../../shared/analysis/similarity';
import type { SimilarityHit } from '../../../shared/types';

/** 构造 K 线；`tradingDates` 允许跳日，验证「按 bar 前进」而非日历日 */
function makeBars(closes: number[], dates?: string[]): SimilarityBar[] {
  return closes.map((close, index) => {
    const tradeDate =
      dates?.[index] ??
      new Date(Date.parse('2020-01-01T00:00:00Z') + index * 86400000).toISOString().slice(0, 10);
    return {
      tradeDate,
      close,
      high: close * 1.02,
      low: close * 0.97,
      volume: 1000,
    };
  });
}

describe('forwardReturns', () => {
  it('按 K 线根数前进，跨越日历日不影响周期语义', () => {
    const bars = makeBars([10, 11, 12, 13, 14, 15, 16]);
    // 第 5 根（索引 5）相对索引 0 的收益，即使日历上跨了 20 天
    const dates = ['2020-01-01', '2020-01-02', '2020-01-03', '2020-01-20', '2020-02-10', '2020-03-01', '2020-03-02'];
    const values = forwardReturns(makeBars([10, 11, 12, 13, 14, 15, 16], dates), 0, [5]);
    expect(values[0]).toBeCloseTo(0.5, 10);
    expect(bars.length).toBe(7);
  });

  it('后续数据不足时该周期为 null，不沿用上一根', () => {
    const bars = makeBars([10, 11, 12]);
    const values = forwardReturns(bars, 0, [1, 5]);
    expect(values[0]).toBeCloseTo(0.1, 10);
    expect(values[1]).toBeNull();
  });

  it('基准收盘价无效时全部为 null', () => {
    const bars = makeBars([10, 11, 12]);
    bars[1] = { ...bars[1], close: null };
    expect(forwardReturns(bars, 1, [1])).toEqual([null]);
  });

  it('除权区间收益直接由复权收盘价得出，不出现假跌幅', () => {
    // 前复权序列在除权日前后连续；收益只用收盘价比值
    const bars = makeBars([10, 10.2, 10.4, 10.6]);
    expect(forwardReturns(bars, 0, [3])[0]).toBeCloseTo(0.06, 10);
  });
});

describe('mfeMae', () => {
  it('先跌后涨的样本同时有大 MAE 与正收益，且 MAE 早于 MFE', () => {
    const bars: SimilarityBar[] = [
      { tradeDate: '2020-01-01', close: 10, high: 10, low: 10, volume: 1 },
      { tradeDate: '2020-01-02', close: 9.2, high: 10, low: 9.1, volume: 1 },
      { tradeDate: '2020-01-03', close: 10.4, high: 11.2, low: 9.2, volume: 1 },
    ];
    const risk = mfeMae(bars, 0, 2);
    expect(risk.mae).toBeCloseTo(-0.09, 10);
    expect(risk.mfe).toBeCloseTo(0.12, 10);
    expect(risk.maeDay).toBe(1);
    expect(risk.mfeDay).toBe(2);
  });

  it('数据不足的周期不参与统计', () => {
    const bars = makeBars([10, 10.5]);
    const risk = mfeMae(bars, 0, 5);
    // 最高价 = 10.5 × 1.02 = 10.71，相对 10 的最大有利偏移为 7.1%
    expect(risk.mfe).toBeCloseTo(0.071, 10);
    expect(risk.mfeDay).toBe(1);
  });
});

describe('summarize 与分位数', () => {
  it('分位数单调', () => {
    const values = Array.from({ length: 30 }, (_, i) => i / 100 - 0.1);
    const stats = summarize(values, 5);
    expect(stats.p10!).toBeLessThanOrEqual(stats.p25!);
    expect(stats.p25!).toBeLessThanOrEqual(stats.median!);
    expect(stats.median!).toBeLessThanOrEqual(stats.p75!);
    expect(stats.p75!).toBeLessThanOrEqual(stats.p90!);
    expect(stats.sampleSize).toBe(30);
    expect(stats.insufficientSample).toBe(false);
  });

  it('样本不足 10 个时只给样本数，结论指标为 null', () => {
    const stats = summarize([0.1, 0.2, -0.1], 1);
    expect(stats.sampleSize).toBe(3);
    expect(stats.insufficientSample).toBe(true);
    expect(stats.mean).toBeNull();
    expect(stats.median).toBeNull();
    expect(stats.winRate).toBeNull();
    expect(stats.p10).toBeNull();
    expect(stats.mfe).toBeNull();
  });

  it('胜率按收益大于零统计，null 不参与', () => {
    const values = [0.1, -0.05, 0.2, null, null];
    const stats = summarize([...values, ...Array.from({ length: 10 }, () => 0.01)], 1);
    expect(stats.sampleSize).toBe(13);
    expect(stats.winRate).toBeCloseTo(12 / 13, 10);
  });

  it('分位数使用线性插值', () => {
    expect(percentile([0, 1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([0, 10], 25)).toBeCloseTo(2.5, 10);
    expect(median([3, 1, 2])).toBe(2);
  });
});

describe('基线抽样与对照', () => {
  const closes = Array.from({ length: 400 }, (_, i) => 10 + Math.sin(i / 7) + i * 0.01);

  it('同参数两次抽样完全一致（不使用随机数）', () => {
    const bars = makeBars(closes);
    const options = {
      windowLength: 20,
      maxHorizon: 5,
      current: { startIndex: 380, endIndex: 399 },
    };
    const first = selectBaselineWindows(bars, 20, 5, options.current, '600519');
    const second = selectBaselineWindows(bars, 20, 5, options.current, '600519');
    expect(first).toEqual(second);
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThanOrEqual(50);
  });

  it('抽样窗口本身必须合法（不与当前窗口重叠、留足后续行情）', () => {
    const bars = makeBars(closes);
    const current = { startIndex: 380, endIndex: 399 };
    const windows = selectBaselineWindows(bars, 20, 5, current, '600519');
    for (const window of windows) {
      expect(window.endIndex + 5).toBeLessThanOrEqual(bars.length - 1);
      expect(window.endIndex < current.startIndex || window.startIndex > current.endIndex).toBe(true);
      expect(window.endIndex - window.startIndex + 1).toBe(20);
    }
  });

  it('基线百分位可直读，样本不足时不给结论', () => {
    const baselineValues = new Map<number, number[]>([
      [5, Array.from({ length: 200 }, (_, i) => i / 1000 - 0.1)],
    ]);
    const hitStats = summarize([0.02, 0.03, 0.01, 0.02, 0.04, 0.03, 0.02, 0.01, 0.02, 0.03], 5, {
      mfe: [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
      mae: [-0.02, -0.02, -0.02, -0.02, -0.02, -0.02, -0.02, -0.02, -0.02, -0.02],
    });
    const [comparison] = compareToBaseline([hitStats], baselineValues, 'overall');
    expect(comparison.baselineMedian).not.toBeNull();
    expect(comparison.medianDelta).not.toBeNull();
    expect(comparison.baselinePercentile).toBeGreaterThan(50);
    expect(comparison.baselinePercentile).toBeLessThanOrEqual(100);
  });

  it('基线样本低于门槛时由调用方标记不可用（对照仍返回 null 差值）', () => {
    const baselineValues = new Map<number, number[]>();
    const hitStats = summarize(Array.from({ length: 12 }, () => 0.02), 5);
    const [comparison] = compareToBaseline([hitStats], baselineValues, 'overall');
    expect(BASELINE_MIN_SAMPLE).toBe(100);
    expect(comparison.baselineMedian).toBeNull();
    expect(comparison.baselinePercentile).toBeNull();
  });
});

describe('downsamplePath', () => {
  it('固定 20 点、首项为 0，数据不足时返回空数组', () => {
    const bars = makeBars(Array.from({ length: 40 }, (_, i) => 10 + i * 0.1));
    const path = downsamplePath(bars, 0, 20);
    expect(path).toHaveLength(20);
    expect(path[0]).toBe(0);
    expect(path[path.length - 1]).toBeCloseTo(12 / 10 - 1, 10);

    expect(downsamplePath(bars, 39, 20)).toEqual([]);
  });
});

describe('wilsonInterval 与行业分组对照', () => {
  function hit(peer: boolean, returns: Array<number | null>): SimilarityHit {
    return { industryPeer: peer, forwardReturns: returns } as unknown as SimilarityHit;
  }

  it('Wilson 区间覆盖点估计且落在 [0,1]', () => {
    const interval = wilsonInterval(50, 100);
    expect(interval).not.toBeNull();
    expect(interval!.lower).toBeGreaterThan(0.39);
    expect(interval!.lower).toBeLessThan(0.5);
    expect(interval!.upper).toBeGreaterThan(0.5);
    expect(interval!.upper).toBeLessThan(0.61);
    expect(wilsonInterval(0, 0)).toBeNull();
  });

  it('两组胜率与差值', () => {
    const hits: SimilarityHit[] = [
      ...Array.from({ length: 12 }, () => hit(true, [0.02])),
      ...Array.from({ length: 8 }, () => hit(true, [-0.01])),
      ...Array.from({ length: 15 }, () => hit(false, [0.03])),
      ...Array.from({ length: 15 }, () => hit(false, [-0.02])),
    ];
    const [row] = compareIndustryPeers(hits, [1]);
    expect(row.sameIndustry.sampleSize).toBe(20);
    expect(row.sameIndustry.winRate).toBeCloseTo(0.6, 10);
    expect(row.otherIndustry.sampleSize).toBe(30);
    expect(row.otherIndustry.winRate).toBeCloseTo(0.5, 10);
    expect(row.winRateDelta).toBeCloseTo(0.1, 10);
    expect(row.insufficientSample).toBe(false);
  });

  it('任一组样本 < 10 时胜率与差值置空', () => {
    const hits: SimilarityHit[] = [
      ...Array.from({ length: 6 }, () => hit(true, [0.02])),
      ...Array.from({ length: 20 }, () => hit(false, [0.01])),
    ];
    const [row] = compareIndustryPeers(hits, [1]);
    expect(row.sameIndustry.sampleSize).toBe(6);
    expect(row.sameIndustry.winRate).toBeNull();
    expect(row.sameIndustry.ciLower).toBeNull();
    expect(row.winRateDelta).toBeNull();
    expect(row.insufficientSample).toBe(true);
  });
});
