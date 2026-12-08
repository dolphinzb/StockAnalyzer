import { describe, expect, it } from 'vitest';

import {
  dedupeOverlappingHits,
  enumerateCandidateWindows,
  normalizeWindow,
  pearson,
  scoreSimilarity,
  scoreSimilarityWindow,
  sortHits,
  truncateTopK,
  type IndexedCandidate,
  type SimilarityBar,
} from '../../../shared/analysis/similarity';

/** 构造按交易日升序的 K 线（close 由数组给出，high/low 略高于/低于 close） */
function makeBars(closes: number[], startDate = '2020-01-01'): SimilarityBar[] {
  const start = Date.parse(`${startDate}T00:00:00Z`);
  return closes.map((close, index) => {
    const date = new Date(start + index * 86400000).toISOString().slice(0, 10);
    return {
      tradeDate: date,
      close,
      high: close * 1.01,
      low: close * 0.99,
      volume: 1000 + index,
    };
  });
}

describe('normalizeWindow', () => {
  it('按首项归一，首项恒为 1', () => {
    const normalized = normalizeWindow([10, 10.5, 9.8, 10.2]);
    expect(normalized[0]).toBe(1);
    expect(normalized[1]).toBeCloseTo(1.05, 10);
    expect(normalized[2]).toBeCloseTo(0.98, 10);
  });

  it('长度不足 2 时报错', () => {
    expect(() => normalizeWindow([10])).toThrow(/长度不足/);
    expect(() => normalizeWindow([])).toThrow(/长度不足/);
  });

  it('含 NaN 或非正价格时报错', () => {
    expect(() => normalizeWindow([10, Number.NaN])).toThrow(/有限数字/);
    expect(() => normalizeWindow([10, 0])).toThrow(/正数/);
    expect(() => normalizeWindow([-1, 2])).toThrow(/正数/);
  });
});

describe('pearson', () => {
  it('完全同形相关系数为 1', () => {
    expect(pearson([1, 2, 3, 4], [1, 2, 3, 4])).toBeCloseTo(1, 10);
  });

  it('反向相关系数为 -1', () => {
    expect(pearson([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1, 10);
  });

  it('零方差返回 0 而不是 NaN', () => {
    expect(pearson([1, 1, 1, 1], [1, 2, 3, 4])).toBe(0);
    expect(pearson([1, 1, 1, 1], [2, 2, 2, 2])).toBe(0);
  });

  it('长度不一致返回 0', () => {
    expect(pearson([1, 2, 3], [1, 2])).toBe(0);
  });
});

describe('scoreSimilarity', () => {
  it('完全相同的窗口得分接近 1 且形状项为 1', () => {
    const closes = [10, 10.2, 10.5, 10.3, 10.8];
    const result = scoreSimilarity(closes, closes);
    expect(result.shapeSimilarity).toBeCloseTo(1, 10);
    expect(result.score).toBeCloseTo(1, 10);
    expect(result.amplitudeDiff).toBeCloseTo(0, 10);
    expect(result.volatilityDiff).toBeCloseTo(0, 10);
  });

  it('反向走势形状项为 0，综合分仍落在 [0,1]', () => {
    const result = scoreSimilarity([10, 11, 12, 13], [10, 9, 8, 7]);
    expect(result.shapeSimilarity).toBe(0);
    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(result.score).toBeLessThanOrEqual(1);
  });

  it('同形不同价位得分接近 1（只比形状）', () => {
    const base = [10, 10.5, 11, 10.8];
    const scaled = base.map(value => value * 7);
    const result = scoreSimilarity(base, scaled);
    expect(result.shapeSimilarity).toBeCloseTo(1, 10);
    expect(result.score).toBeCloseTo(1, 10);
  });
});

describe('scoreSimilarityWindow', () => {
  it('与数组版打分完全等价', () => {
    const bars = makeBars([10, 10.5, 10.2, 10.8, 11.2, 11.0, 11.6]);
    const current = [10.1, 10.6, 10.3, 10.9, 11.3];
    const fromWindow = scoreSimilarityWindow(current, bars, 1, 5);
    const fromArray = scoreSimilarity(current, [10.5, 10.2, 10.8, 11.2, 11.0]);
    expect(fromWindow.score).toBeCloseTo(fromArray.score, 12);
    expect(fromWindow.shapeSimilarity).toBeCloseTo(fromArray.shapeSimilarity, 12);
    expect(fromWindow.amplitudeDiff).toBeCloseTo(fromArray.amplitudeDiff, 12);
    expect(fromWindow.volatilityDiff).toBeCloseTo(fromArray.volatilityDiff, 12);
  });

  it('长度不匹配时报错', () => {
    const bars = makeBars([10, 11, 12, 13]);
    expect(() => scoreSimilarityWindow([10, 11], bars, 0, 3)).toThrow(/长度不匹配/);
  });
});

describe('enumerateCandidateWindows', () => {
  const windowLength = 20;
  const maxHorizon = 5;

  it('排除后续行情不足的窗口', () => {
    // 3*20 天跨度可满足；末尾留 5 根 → 最后一个合法窗口结束于 length-6
    const bars = makeBars(Array.from({ length: 60 }, (_, i) => 10 + i * 0.1));
    const windows = enumerateCandidateWindows(bars, {
      windowLength,
      maxHorizon,
      current: { startIndex: 60 - windowLength, endIndex: 59 },
    });
    for (const window of windows) {
      expect(window.endIndex + maxHorizon).toBeLessThanOrEqual(59);
    }
  });

  it('排除与当前窗口重叠的窗口', () => {
    const bars = makeBars(Array.from({ length: 80 }, (_, i) => 10 + i * 0.1));
    const current = { startIndex: 60, endIndex: 79 };
    const windows = enumerateCandidateWindows(bars, { windowLength, maxHorizon, current });
    for (const window of windows) {
      expect(window.endIndex < current.startIndex || window.startIndex > current.endIndex).toBe(true);
    }
  });

  it('排除首尾日历跨度超过 windowLength × 3 天的窗口（长期停牌）', () => {
    const bars = makeBars(Array.from({ length: 80 }, (_, i) => 10 + i * 0.1));
    // 把第 30 根之后的日期整体后移 200 天，制造跨年停牌
    for (let i = 30; i < bars.length; i++) {
      const shifted = Date.parse(`${bars[i].tradeDate}T00:00:00Z`) + 200 * 86400000;
      bars[i] = { ...bars[i], tradeDate: new Date(shifted).toISOString().slice(0, 10) };
    }
    const windows = enumerateCandidateWindows(bars, {
      windowLength,
      maxHorizon,
      current: { startIndex: 79, endIndex: 79 },
    });
    for (const window of windows) {
      const span =
        (Date.parse(`${bars[window.endIndex].tradeDate}T00:00:00Z`) -
          Date.parse(`${bars[window.startIndex].tradeDate}T00:00:00Z`)) /
        86400000;
      expect(span).toBeLessThanOrEqual(windowLength * 3);
    }
  });

  it('窗口之前历史不足 windowLength + maxHorizon 的起始位置不被枚举', () => {
    const bars = makeBars(Array.from({ length: 80 }, (_, i) => 10 + i * 0.1));
    const windows = enumerateCandidateWindows(bars, {
      windowLength,
      maxHorizon,
      current: { startIndex: 79, endIndex: 79 },
    });
    for (const window of windows) {
      expect(window.startIndex).toBeGreaterThanOrEqual(windowLength + maxHorizon);
    }
  });

  it('空区间（-1,-1）表示「不与任何窗口重叠」，不排除任何候选', () => {
    const bars = makeBars(Array.from({ length: 80 }, (_, i) => 10 + i * 0.1));
    const all = enumerateCandidateWindows(bars, {
      windowLength,
      maxHorizon,
      current: { startIndex: -1, endIndex: -1 },
    });
    const excluded = enumerateCandidateWindows(bars, {
      windowLength,
      maxHorizon,
      current: { startIndex: 40, endIndex: 59 },
    });
    expect(all.length).toBeGreaterThan(excluded.length);
    expect(all.length).toBe(80 - windowLength - maxHorizon - (windowLength + maxHorizon) + 1);
  });

  it('窗口内含无效收盘价时整窗排除', () => {
    const closes = Array.from({ length: 80 }, (_, i) => 10 + i * 0.1);
    closes[40] = Number.NaN;
    const bars = makeBars(closes);
    const windows = enumerateCandidateWindows(bars, {
      windowLength,
      maxHorizon,
      current: { startIndex: 79, endIndex: 79 },
    });
    for (const window of windows) {
      expect(window.startIndex > 40 || window.endIndex < 40).toBe(true);
    }
  });
});

describe('dedupeOverlappingHits', () => {
  it('相邻重叠窗口只保留相似度最高的一个', () => {
    const candidates: IndexedCandidate<number>[] = [
      { stockCode: '600000', startIndex: 10, endIndex: 29, score: 0.8, data: 1 },
      { stockCode: '600000', startIndex: 15, endIndex: 34, score: 0.9, data: 2 },
      { stockCode: '600000', startIndex: 20, endIndex: 39, score: 0.7, data: 3 },
    ];
    const result = dedupeOverlappingHits(candidates);
    expect(result).toHaveLength(1);
    expect(result[0].data).toBe(2);
  });

  it('不同股票不互相去重', () => {
    const candidates: IndexedCandidate<number>[] = [
      { stockCode: '600000', startIndex: 10, endIndex: 29, score: 0.9, data: 1 },
      { stockCode: '000001', startIndex: 10, endIndex: 29, score: 0.8, data: 2 },
    ];
    expect(dedupeOverlappingHits(candidates)).toHaveLength(2);
  });

  it('重叠比例不超过 50% 时两者都保留', () => {
    const candidates: IndexedCandidate<number>[] = [
      { stockCode: '600000', startIndex: 0, endIndex: 19, score: 0.9, data: 1 },
      // 重叠 9 根 / 20 = 45%
      { stockCode: '600000', startIndex: 11, endIndex: 30, score: 0.8, data: 2 },
    ];
    expect(dedupeOverlappingHits(candidates)).toHaveLength(2);
  });
});

describe('排序', () => {
  it('同分按结束日期升序、代码升序稳定排序', () => {
    const hits = [
      { stockCode: '600000', endDate: '2021-03-01', score: 0.8 },
      { stockCode: '000001', endDate: '2021-03-01', score: 0.8 },
      { stockCode: '600001', endDate: '2021-01-04', score: 0.8 },
    ];
    const sorted = sortHits(hits);
    expect(sorted.map(hit => `${hit.stockCode}@${hit.endDate}`)).toEqual([
      '600001@2021-01-04',
      '000001@2021-03-01',
      '600000@2021-03-01',
    ]);
  });

  it('顺序完全由 score 决定，与行业标记无关', () => {
    const hits = [
      { stockCode: 'A', endDate: '2021-01-01', score: 0.6, industryPeer: true },
      { stockCode: 'B', endDate: '2021-01-02', score: 0.9, industryPeer: false },
    ];
    expect(sortHits(hits).map(hit => hit.stockCode)).toEqual(['B', 'A']);
  });

  it('topK 截断会给出标记', () => {
    const items = [1, 2, 3, 4];
    expect(truncateTopK(items, 2)).toEqual({ items: [1, 2], truncated: true });
    expect(truncateTopK(items, 10)).toEqual({ items: [1, 2, 3, 4], truncated: false });
  });
});
