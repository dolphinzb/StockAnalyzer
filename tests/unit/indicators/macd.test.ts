import { describe, expect, it } from 'vitest';
import { computeMACD } from '../../../shared/indicators/macd';

describe('computeMACD', () => {
  it('HIST 等于两倍 DIF 与 DEA 之差', () => {
    const { dif, dea, hist } = computeMACD([10, 11, 12, 13], { fast: 2, slow: 3, signal: 2 });
    expect(dif[0]).toBe(0);
    expect(dea[0]).toBe(0);
    expect(hist[0]).toBe(0);
    for (let i = 0; i < hist.length; i++) {
      if (dif[i] === null || dea[i] === null) continue;
      expect(hist[i]).toBeCloseTo(2 * ((dif[i] as number) - (dea[i] as number)), 10);
    }
    expect(hist[1]).toBeCloseTo(0.1111, 4);
    expect(hist[2]).toBeCloseTo(0.1296, 4);
    expect(hist[3]).toBeCloseTo(0.102, 3);
  });

  it('fast >= slow 时返回全 null', () => {
    const result = computeMACD([10, 11, 12], { fast: 5, slow: 5, signal: 3 });
    expect(result.dif).toEqual([null, null, null]);
    expect(result.dea).toEqual([null, null, null]);
    expect(result.hist).toEqual([null, null, null]);
  });

  it('断点后重新递推，不沿用断点前状态', () => {
    const { dif } = computeMACD([10, 11, null, 12, 13], { fast: 2, slow: 3, signal: 2 });
    expect(dif[2]).toBeNull();
    expect(dif[3]).toBeCloseTo(0, 10);
    expect(dif[4]).toBeGreaterThan(0);
  });
});
