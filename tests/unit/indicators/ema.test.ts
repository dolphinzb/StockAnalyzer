import { describe, expect, it } from 'vitest';
import { computeEMA } from '../../../shared/indicators/ema';

describe('computeEMA', () => {
  it('以首个有效值为种子，首根即有值', () => {
    const result = computeEMA([10, 11, 12], 2);
    expect(result[0]).toBe(10);
    expect(result[1]).toBeCloseTo(10.6667, 4);
    expect(result[2]).toBeCloseTo(11.5556, 4);
  });

  it('period=1 时退化为原值', () => {
    expect(computeEMA([10, 11, 12], 1)).toEqual([10, 11, 12]);
  });

  it('断点重置递推状态，断点后以新值重新作为种子', () => {
    const result = computeEMA([10, 11, null, 20, 22], 2);
    expect(result[0]).toBe(10);
    expect(result[1]).toBeCloseTo(10.6667, 4);
    expect(result[2]).toBeNull();
    expect(result[3]).toBe(20);
    expect(result[4]).toBeCloseTo(21.3333, 4);
  });

  it('非法周期返回全 null', () => {
    expect(computeEMA([10, 11], 0)).toEqual([null, null]);
    expect(computeEMA([10, 11], 2.5)).toEqual([null, null]);
  });
});
