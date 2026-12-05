import type { MaLineConfig, MaSeries } from '../types';

/**
 * 计算简单移动平均（SMA）序列。
 *
 * - period 必须是 >= 1 的整数，否则返回全 null 序列
 * - NaN / null / 非有限值视为断点，不参与平均
 * - 滚动窗口内有效值不足 period 个时结果为 null（预热期与断点后）
 */
export function computeMA(closes: ReadonlyArray<number | null>, period: number): Array<number | null> {
  const result: Array<number | null> = closes.map(() => null);
  if (!Number.isInteger(period) || period < 1) return result;

  const window: Array<number | null> = [];
  let sum = 0;
  let validCount = 0;

  for (let i = 0; i < closes.length; i++) {
    const raw = closes[i];
    const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    window.push(value);
    if (value !== null) {
      sum += value;
      validCount++;
    }

    if (window.length > period) {
      const dropped = window.shift() ?? null;
      if (dropped !== null) {
        sum -= dropped;
        validCount--;
      }
    }

    if (validCount === period) result[i] = sum / period;
  }

  return result;
}

/**
 * 按配置顺序计算每条 MA 的序列，并原样保留颜色与可见性。
 */
export function computeMaSeries(
  closes: ReadonlyArray<number | null>,
  lines: ReadonlyArray<MaLineConfig>,
): MaSeries[] {
  return lines.map((line) => ({
    period: line.period,
    color: line.color,
    visible: line.visible,
    values: computeMA(closes, line.period),
  }));
}
