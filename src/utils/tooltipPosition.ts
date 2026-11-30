const TOOLTIP_OFFSET_X = 12;
const TOOLTIP_EDGE_MARGIN = 8;

/** 计算 fixed 定位 tooltip 的左边缘，确保靠近视口右侧时仍完整可见 */
export function clampTooltipLeft(
  clientX: number,
  tooltipWidth: number,
  viewportWidth: number,
  offsetX = TOOLTIP_OFFSET_X,
  margin = TOOLTIP_EDGE_MARGIN
): number {
  const maxLeft = viewportWidth - tooltipWidth - margin;
  return Math.max(margin, Math.min(clientX + offsetX, maxLeft));
}
