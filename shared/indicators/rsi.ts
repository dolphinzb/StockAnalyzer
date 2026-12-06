/** 单周期 RSI 计算 */
function computeSingleRSI(closes: ReadonlyArray<number | null>, period: number): Array<number | null> {
  const result: Array<number | null> = closes.map(() => null);

  let previousClose: number | null = null;
  let sampleCount = 0;
  let sumGain = 0;
  let sumLoss = 0;
  let averageGain = 0;
  let averageLoss = 0;

  for (let i = 0; i < closes.length; i++) {
    const raw = closes[i];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      previousClose = null;
      sampleCount = 0;
      sumGain = 0;
      sumLoss = 0;
      continue;
    }

    if (previousClose === null) {
      previousClose = raw;
      continue;
    }

    const change = raw - previousClose;
    previousClose = raw;
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;

    if (sampleCount < period) {
      sumGain += gain;
      sumLoss += loss;
      sampleCount += 1;
      if (sampleCount === period) {
        averageGain = sumGain / period;
        averageLoss = sumLoss / period;
        result[i] = toRSI(averageGain, averageLoss);
      }
      continue;
    }

    averageGain = (averageGain * (period - 1) + gain) / period;
    averageLoss = (averageLoss * (period - 1) + loss) / period;
    result[i] = toRSI(averageGain, averageLoss);
  }

  return result;
}

function toRSI(averageGain: number, averageLoss: number): number {
  if (averageLoss === 0) return averageGain === 0 ? 50 : 100;
  return 100 - 100 / (1 + averageGain / averageLoss);
}

/**
 * 按 Wilder 平滑计算多个周期的 RSI。
 *
 * - 首个值出现在第 `period` 个涨跌样本处（即第 `period + 1` 根有效收盘价）
 * - 初值取前 `period` 个涨跌的简单平均，之后按 `(prev × (period−1) + current) / period` 递推
 * - 无跌有涨为 100，无涨无跌为 50
 * - 遇断点重置递推状态并重新预热
 *
 * 返回顺序与入参 `periods` 一致；非法周期返回全 null 序列。
 */
export function computeRSI(
  closes: ReadonlyArray<number | null>,
  periods: ReadonlyArray<number>,
): Array<Array<number | null>> {
  return periods.map((period) => {
    if (!Number.isInteger(period) || period < 1) {
      return closes.map(() => null);
    }
    return computeSingleRSI(closes, period);
  });
}
