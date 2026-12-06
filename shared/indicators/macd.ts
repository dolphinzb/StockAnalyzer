import { computeEMA } from './ema';

/** MACD 参数 */
export interface MacdParams {
  /** 快线周期 */
  fast: number;
  /** 慢线周期 */
  slow: number;
  /** 信号线周期 */
  signal: number;
}

/** MACD 三条序列（与收盘价等长，缺失处为 null） */
export interface MacdSeries {
  dif: Array<number | null>;
  dea: Array<number | null>;
  hist: Array<number | null>;
}

function allNull(length: number): Array<number | null> {
  return Array.from({ length }, () => null);
}

/**
 * 计算 MACD。
 *
 * - `DIF = EMA(close, fast) − EMA(close, slow)`
 * - `DEA = EMA(DIF, signal)`
 * - `HIST = 2 × (DIF − DEA)`（国内行情软件惯例）
 *
 * 参数非法（非正整数或 fast >= slow）时返回全 null 序列。
 */
export function computeMACD(
  closes: ReadonlyArray<number | null>,
  params: MacdParams,
): MacdSeries {
  const { fast, slow, signal } = params;
  const length = closes.length;
  const empty: MacdSeries = { dif: allNull(length), dea: allNull(length), hist: allNull(length) };

  const isValid = (value: number): boolean => Number.isInteger(value) && value >= 1;
  if (!isValid(fast) || !isValid(slow) || !isValid(signal) || fast >= slow) return empty;

  const fastEma = computeEMA(closes, fast);
  const slowEma = computeEMA(closes, slow);

  const dif: Array<number | null> = closes.map((_, i) => {
    const a = fastEma[i];
    const b = slowEma[i];
    return a === null || b === null ? null : a - b;
  });

  const dea = computeEMA(dif, signal);

  const hist: Array<number | null> = closes.map((_, i) => {
    const d = dif[i];
    const e = dea[i];
    return d === null || e === null ? null : 2 * (d - e);
  });

  return { dif, dea, hist };
}
