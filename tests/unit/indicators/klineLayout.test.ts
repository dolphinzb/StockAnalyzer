import { describe, expect, it } from 'vitest';
import { computeLayout } from '../../../src/composables/useKlineChart';

const HEIGHT = 450;
const DATE_AXIS = 30;
const PADDING_TOP = 20;

describe('computeLayout', () => {
  it('无副图时保持改造前比例', () => {
    const layout = computeLayout(HEIGHT, 0);
    expect(layout.mainTop).toBe(PADDING_TOP);
    expect(layout.mainHeight).toBeCloseTo(HEIGHT * 0.7 - PADDING_TOP, 6);
    expect(layout.volumeTop).toBeCloseTo(HEIGHT * 0.7, 6);
    expect(layout.volumeHeight).toBeCloseTo(HEIGHT * 0.2, 6);
    expect(layout.dateAxisTop).toBeCloseTo(HEIGHT - DATE_AXIS, 6);
    expect(layout.panes).toEqual([]);
  });

  it('一个副图按 6 : 1.2 : 2.4 分配，日期轴固定 30px', () => {
    const layout = computeLayout(HEIGHT, 1);
    const usable = HEIGHT - DATE_AXIS;
    expect(layout.dateAxisTop).toBeCloseTo(usable, 6);
    expect(layout.mainHeight).toBeCloseTo((usable * 6) / 9.6 - PADDING_TOP, 6);
    expect(layout.volumeHeight).toBeCloseTo((usable * 1.2) / 9.6, 6);
    expect(layout.panes).toHaveLength(1);
    expect(layout.panes[0].height).toBeCloseTo((usable * 2.4) / 9.6, 6);
    expect(layout.panes[0].top).toBeCloseTo(layout.volumeTop + layout.volumeHeight, 6);
  });

  it('两个副图等高且铺满到日期轴', () => {
    const layout = computeLayout(HEIGHT, 2);
    const usable = HEIGHT - DATE_AXIS;
    expect(layout.panes).toHaveLength(2);
    expect(layout.panes[0].height).toBeCloseTo((usable * 2.4) / 12, 6);
    expect(layout.panes[1].height).toBeCloseTo(layout.panes[0].height, 6);
    const lastPaneBottom = layout.panes[1].top + layout.panes[1].height;
    expect(lastPaneBottom).toBeCloseTo(layout.dateAxisTop, 6);
  });

  it('副图数量超过 2 时按 2 个计算', () => {
    const layout = computeLayout(HEIGHT, 5);
    expect(layout.panes).toHaveLength(2);
  });

  it('主图、成交量、副图互不重叠且顺序自上而下', () => {
    const layout = computeLayout(HEIGHT, 2);
    expect(layout.mainTop).toBeLessThan(layout.volumeTop);
    expect(layout.volumeTop).toBeCloseTo(layout.mainTop + layout.mainHeight, 6);
    expect(layout.panes[0].top).toBeGreaterThanOrEqual(layout.volumeTop + layout.volumeHeight - 1e-9);
    expect(layout.panes[1].top).toBeGreaterThanOrEqual(layout.panes[0].top + layout.panes[0].height - 1e-9);
    expect(layout.dateAxisTop).toBeLessThanOrEqual(HEIGHT);
  });
});
