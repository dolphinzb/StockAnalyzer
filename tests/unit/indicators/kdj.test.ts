import { describe, expect, it } from 'vitest';
import { computeKDJ, type OhlcBar } from '../../../shared/indicators/kdj';

function flatBar(price: number): OhlcBar {
  return { high: price, low: price, close: price };
}

describe('computeKDJ', () => {
  it('预热期为 null，分母为 0 时 RSV 取 0', () => {
    const bars = [flatBar(10), flatBar(10), flatBar(10)];
    const { k, d, j } = computeKDJ(bars, { period: 3, kPeriod: 3, dPeriod: 3 });
    expect(k.slice(0, 2)).toEqual([null, null]);
    expect(k[2]).toBeCloseTo(33.3333, 4);
    expect(d[2]).toBeCloseTo(44.4444, 4);
    expect(j[2]).toBeCloseTo(11.1111, 4);
  });

  it('K 线不足 period 时全部为 null', () => {
    const result = computeKDJ([flatBar(10), flatBar(11)], { period: 9, kPeriod: 3, dPeriod: 3 });
    expect(result.k).toEqual([null, null]);
    expect(result.d).toEqual([null, null]);
    expect(result.j).toEqual([null, null]);
  });

  it('断点后 K/D 重置为 50 并重新预热', () => {
    const bars: OhlcBar[] = [
      flatBar(10), flatBar(10), flatBar(10),
      { high: null, low: null, close: null },
      flatBar(10), flatBar(10), flatBar(10),
    ];
    const { k } = computeKDJ(bars, { period: 3, kPeriod: 3, dPeriod: 3 });
    expect(k[2]).toBeCloseTo(33.3333, 4);
    expect(k[3]).toBeNull();
    expect(k[5]).toBeNull();
    expect(k[6]).toBeCloseTo(33.3333, 4);
  });

  it('非法参数返回全 null', () => {
    const result = computeKDJ([flatBar(10)], { period: 0, kPeriod: 3, dPeriod: 3 });
    expect(result.k).toEqual([null]);
  });
});
