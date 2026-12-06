import { describe, expect, it } from 'vitest';
import { computeRSI } from '../../../shared/indicators/rsi';

describe('computeRSI', () => {
  it('首个值用简单平均，位于第 period 个涨跌处', () => {
    const [values] = computeRSI([10, 12, 11], [2]);
    expect(values[0]).toBeNull();
    expect(values[1]).toBeNull();
    expect(values[2]).toBeCloseTo(66.6667, 4);
  });

  it('只涨不跌为 100', () => {
    const [values] = computeRSI([10, 11, 12], [2]);
    expect(values[2]).toBe(100);
  });

  it('无涨无跌为 50', () => {
    const [values] = computeRSI([10, 10, 10], [2]);
    expect(values[2]).toBe(50);
  });

  it('多周期独立输出，长周期预热更久', () => {
    const closes = Array.from({ length: 30 }, (_, i) => 10 + i);
    const [short, medium, long] = computeRSI(closes, [6, 12, 24]);
    expect(short[5]).toBeNull();
    expect(short[6]).toBe(100);
    expect(medium[11]).toBeNull();
    expect(medium[12]).toBe(100);
    expect(long[23]).toBeNull();
    expect(long[24]).toBe(100);
  });

  it('断点重置并重新预热', () => {
    const [values] = computeRSI([10, 11, 12, null, 20, 21, 22], [2]);
    expect(values[2]).toBe(100);
    expect(values[3]).toBeNull();
    expect(values[4]).toBeNull();
    expect(values[5]).toBeNull();
    expect(values[6]).toBe(100);
  });

  it('非法周期返回全 null', () => {
    const [values] = computeRSI([10, 11], [0]);
    expect(values).toEqual([null, null]);
  });
});
