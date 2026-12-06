import { computeMA } from './ma';

/** BOLL 参数 */
export interface BollParams {
  /** 中轨周期 */
  period: number;
  /** 标准差倍数 */
  multiplier: number;
}

/** BOLL 三条轨道（与收盘价等长，缺失处为 null） */
export interface BollSeries {
  mid: Array<number | null>;
  upper: Array<number | null>;
  lower: Array<number | null>;
}

/**
 * 计算布林带。
 *
 * - `MID = MA(close, period)`
 * - `STD` 为同一窗口内有效收盘价的总体标准差（除以 period）
 * - `UP = MID + multiplier × STD`，`LOW = MID − multiplier × STD`
 *
 * 窗口内有效收盘价不足 period 个时三条轨道均为 null（与 MA 窗口语义一致）。
 */
export function computeBOLL(
  closes: ReadonlyArray<number | null>,
  params: BollParams,
): BollSeries {
  const { period, multiplier } = params;
  const length = closes.length;
  const empty: BollSeries = {
    mid: Array.from({ length }, () => null),
    upper: Array.from({ length }, () => null),
    lower: Array.from({ length }, () => null),
  };

  if (!Number.isInteger(period) || period < 1) return empty;
  if (!Number.isFinite(multiplier) || multiplier <= 0) return empty;

  const mid = computeMA(closes, period);
  const upper: Array<number | null> = Array.from({ length }, () => null);
  const lower: Array<number | null> = Array.from({ length }, () => null);

  const window: Array<number | null> = [];
  let sum = 0;
  let sumSquares = 0;
  let validCount = 0;

  for (let i = 0; i < length; i++) {
    const raw = closes[i];
    const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    window.push(value);
    if (value !== null) {
      sum += value;
      sumSquares += value * value;
      validCount++;
    }

    if (window.length > period) {
      const dropped = window.shift() ?? null;
      if (dropped !== null) {
        sum -= dropped;
        sumSquares -= dropped * dropped;
        validCount--;
      }
    }

    const middle = mid[i];
    if (validCount !== period || middle === null) continue;

    // 总体标准差：E[x²] − E[x]²，浮点误差用 max(0, …) 兜底
    const mean = sum / period;
    const variance = Math.max(0, sumSquares / period - mean * mean);
    const deviation = Math.sqrt(variance);
    upper[i] = middle + multiplier * deviation;
    lower[i] = middle - multiplier * deviation;
  }

  return { mid, upper, lower };
}
