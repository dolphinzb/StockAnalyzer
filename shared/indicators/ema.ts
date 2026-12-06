/**
 * 指数移动平均（EMA）
 *
 * 口径（与国内行情软件一致）：
 * - `α = 2 / (period + 1)`
 * - 以首个有效值为种子，首根有效数据即有输出，不存在预热期
 * - 遇到 null / NaN / Infinity 视为断点，重置递推状态
 */
export function computeEMA(
  values: ReadonlyArray<number | null>,
  period: number,
): Array<number | null> {
  const result: Array<number | null> = values.map(() => null);
  if (!Number.isInteger(period) || period < 1) return result;

  const alpha = 2 / (period + 1);
  let previous: number | null = null;

  for (let i = 0; i < values.length; i++) {
    const raw = values[i];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      previous = null;
      continue;
    }
    previous = previous === null ? raw : alpha * raw + (1 - alpha) * previous;
    result[i] = previous;
  }

  return result;
}
