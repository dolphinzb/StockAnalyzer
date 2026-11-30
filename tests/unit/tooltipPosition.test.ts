import { describe, expect, it } from 'vitest';
import { clampTooltipLeft } from '../../src/utils/tooltipPosition';

describe('clampTooltipLeft', () => {
  it('鼠标靠近右边界时把 tooltip 左边缘钳制在视口内', () => {
    expect(clampTooltipLeft(980, 180, 1000)).toBe(812);
  });

  it('鼠标远离右边界时保留原有 12px 偏移', () => {
    expect(clampTooltipLeft(100, 180, 1000)).toBe(112);
  });
});
