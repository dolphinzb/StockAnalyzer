import { describe, expect, it } from 'vitest';
import { computeBOLL } from '../../../shared/indicators/boll';

describe('computeBOLL', () => {
  it('中轨为 MA，上下轨按总体标准差展开', () => {
    const { mid, upper, lower } = computeBOLL([1, 2, 3], { period: 3, multiplier: 2 });
    expect(mid).toEqual([null, null, 2]);
    expect(upper[2]).toBeCloseTo(3.63299, 4);
    expect(lower[2]).toBeCloseTo(0.36701, 4);
  });

  it('K 线不足 period 时全部为 null', () => {
    const result = computeBOLL([1, 2], { period: 3, multiplier: 2 });
    expect(result.mid).toEqual([null, null]);
    expect(result.upper).toEqual([null, null]);
    expect(result.lower).toEqual([null, null]);
  });

  it('窗口内出现缺失值时该点为 null', () => {
    const result = computeBOLL([1, null, 3], { period: 3, multiplier: 2 });
    expect(result.mid[2]).toBeNull();
    expect(result.upper[2]).toBeNull();
  });

  it('倍数为 0 或非法周期时返回全 null', () => {
    expect(computeBOLL([1, 2, 3], { period: 3, multiplier: 0 }).mid).toEqual([null, null, null]);
    expect(computeBOLL([1, 2, 3], { period: 0, multiplier: 2 }).mid).toEqual([null, null, null]);
  });
});
