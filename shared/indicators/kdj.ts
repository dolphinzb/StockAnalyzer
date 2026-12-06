/** 参与 KDJ 计算的单根 K 线（缺失字段视为断点） */
export interface OhlcBar {
  high: number | null;
  low: number | null;
  close: number | null;
}

/** KDJ 参数 */
export interface KdjParams {
  /** RSV 周期 */
  period: number;
  /** K 平滑周期 */
  kPeriod: number;
  /** D 平滑周期 */
  dPeriod: number;
}

/** KDJ 三条序列（与 K 线等长，缺失处为 null） */
export interface KdjSeries {
  k: Array<number | null>;
  d: Array<number | null>;
  j: Array<number | null>;
}

const INITIAL_VALUE = 50;

function isValidPeriod(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

function isFiniteNumber(value: number | null): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * 计算 KDJ。
 *
 * - `RSV = (C − LLV(Low, period)) / (HHV(High, period) − LLV(Low, period)) × 100`，分母为 0 时取 0
 * - `K = (kPeriod − 1)/kPeriod × K_prev + 1/kPeriod × RSV`
 * - `D = (dPeriod − 1)/dPeriod × D_prev + 1/dPeriod × K`
 * - `J = 3K − 2D`
 *
 * K/D 初值为 50，从第 `period` 根完整有效 K 线起输出；出现断点时重置回初值并重新预热。
 */
export function computeKDJ(
  bars: ReadonlyArray<OhlcBar>,
  params: KdjParams,
): KdjSeries {
  const length = bars.length;
  const empty: KdjSeries = {
    k: Array.from({ length }, () => null),
    d: Array.from({ length }, () => null),
    j: Array.from({ length }, () => null),
  };

  const { period, kPeriod, dPeriod } = params;
  if (!isValidPeriod(period) || !isValidPeriod(kPeriod) || !isValidPeriod(dPeriod)) return empty;

  const kValues: Array<number | null> = Array.from({ length }, () => null);
  const dValues: Array<number | null> = Array.from({ length }, () => null);
  const jValues: Array<number | null> = Array.from({ length }, () => null);

  /** 有效窗口（按原始顺序，含断点前的数据；断点会清空） */
  const window: OhlcBar[] = [];
  let previousK = INITIAL_VALUE;
  let previousD = INITIAL_VALUE;

  for (let i = 0; i < length; i++) {
    const bar = bars[i];
    if (!isFiniteNumber(bar.high) || !isFiniteNumber(bar.low) || !isFiniteNumber(bar.close)) {
      window.length = 0;
      previousK = INITIAL_VALUE;
      previousD = INITIAL_VALUE;
      continue;
    }

    window.push(bar);
    if (window.length > period) window.shift();
    if (window.length < period) continue;

    let highest = -Infinity;
    let lowest = Infinity;
    for (const item of window) {
      if (item.high !== null && item.high > highest) highest = item.high;
      if (item.low !== null && item.low < lowest) lowest = item.low;
    }

    const denominator = highest - lowest;
    const rsv = denominator === 0 ? 0 : ((bar.close as number) - lowest) / denominator * 100;

    const k = ((kPeriod - 1) / kPeriod) * previousK + (1 / kPeriod) * rsv;
    const d = ((dPeriod - 1) / dPeriod) * previousD + (1 / dPeriod) * k;
    previousK = k;
    previousD = d;

    kValues[i] = k;
    dValues[i] = d;
    jValues[i] = 3 * k - 2 * d;
  }

  return { k: kValues, d: dValues, j: jValues };
}
