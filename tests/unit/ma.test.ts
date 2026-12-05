import { describe, expect, it } from 'vitest';
import type { MaLineConfig } from '../../shared/types';
import { computeMA, computeMaSeries } from '../../shared/indicators/ma';

describe('computeMA', () => {
  it('按滚动平均计算，预热期为 null', () => { expect(computeMA([10, 11, 12, 13, 14], 3)).toEqual([null, null, 11, 12, 13]); });
  it('period=1 时原样返回有限数值', () => { expect(computeMA([10, 11, 12], 1)).toEqual([10, 11, 12]); });
  it('输入不足 period 时全部为 null', () => { expect(computeMA([10, 11], 5)).toEqual([null, null]); });
  it('非法或缺失值视为断点，不参与平均', () => { expect(computeMA([10, Number.NaN, 12, 13, 14], 2)).toEqual([null, null, null, 12.5, 13.5]); });
  it('period 非法时返回全 null', () => { expect(computeMA([10, 11, 12], 0)).toEqual([null, null, null]); expect(computeMA([10, 11, 12], 2.5)).toEqual([null, null, null]); });
});
describe('computeMaSeries', () => {
  it('按配置顺序输出序列，并保留可见性', () => {
    const lines: MaLineConfig[] = [
      { period: 3, color: '#facc15', visible: true },
      { period: 2, color: '#f472b6', visible: false },
    ];
    expect(computeMaSeries([10, 11, 12], lines)).toEqual([
      { period: 3, color: '#facc15', visible: true, values: [null, null, 11] },
      { period: 2, color: '#f472b6', visible: false, values: [null, 10.5, 11.5] },
    ]);
  });
});
