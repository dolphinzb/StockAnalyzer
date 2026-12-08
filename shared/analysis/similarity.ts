/**
 * 形态相似性算法（纯函数）
 *
 * 设计要点（对应 design D1/D2/D5/D6/D13）：
 * - 只用复权收盘价形状：窗口按首日归一，`r_i = close_i / close_0`
 * - 相似度 = Pearson 形状项（硬门槛）+ 幅度项 + 波动率项，最终分落在 [0, 1]
 * - 行业只用于统计分组，不进入 `score`、不绕过形状门槛、不影响排序
 * - 本文件无 IO、不依赖 electron，可被主进程与渲染进程同时 import
 */

/** 参与计算的最小 K 线结构（与行情库行解耦，便于单测） */
export interface SimilarityBar {
  tradeDate: string;
  close: number | null;
  high: number | null;
  low: number | null;
  volume: number | null;
}

/** 窗口在 K 线序列中的索引区间（首尾均含） */
export interface CandidateWindow {
  startIndex: number;
  endIndex: number;
}

/** 相似度打分结果 */
export interface SimilarityScore {
  /** 综合分，落在 [0, 1] */
  score: number;
  /** 形状相关性，落在 [0, 1]（负相关按 0 计） */
  shapeSimilarity: number;
  /** 两窗口累计涨幅的绝对差 */
  amplitudeDiff: number;
  /** 两窗口日收益标准差的绝对差 */
  volatilityDiff: number;
}

/** 单根 K 线的简单收益率 */
function simpleReturns(closes: readonly number[]): number[] {
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    returns.push(closes[i] / closes[i - 1] - 1);
  }
  return returns;
}

/** 窗口累计涨幅（末根 / 首根 − 1） */
export function windowReturn(closes: readonly number[]): number {
  if (closes.length < 2) {
    return 0;
  }
  return closes[closes.length - 1] / closes[0] - 1;
}

/** 窗口日收益标准差（只含 1 个收益时按 0 处理） */
export function windowVolatility(closes: readonly number[]): number {
  const returns = simpleReturns(closes);
  if (returns.length === 0) {
    return 0;
  }
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance =
    returns.reduce((sum, value) => sum + (value - mean) * (value - mean), 0) / returns.length;
  return Math.sqrt(variance);
}

/**
 * 窗口归一化：按首项归一
 *
 * @throws 长度不足 2、含非有限值或非正价格时抛出可读错误（不静默降级）
 */
export function normalizeWindow(closes: readonly number[]): number[] {
  if (closes.length < 2) {
    throw new Error(`窗口长度不足：至少需要 2 根 K 线，实际 ${closes.length}`);
  }
  for (let i = 0; i < closes.length; i++) {
    const value = closes[i];
    if (!Number.isFinite(value)) {
      throw new Error(`窗口第 ${i + 1} 个收盘价不是有限数字`);
    }
    if (value <= 0) {
      throw new Error(`窗口第 ${i + 1} 个收盘价不是正数：${value}`);
    }
  }
  const base = closes[0];
  return closes.map(value => value / base);
}

/**
 * Pearson 相关系数
 *
 * 长度不一致或任一侧零方差时返回 0（而非 NaN），保证下游排序稳定。
 */
export function pearson(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length < 2) {
    return 0;
  }
  const count = a.length;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < count; i++) {
    sumA += a[i];
    sumB += b[i];
  }
  const meanA = sumA / count;
  const meanB = sumB / count;

  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < count; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }
  if (varA <= 0 || varB <= 0) {
    return 0;
  }
  const value = cov / Math.sqrt(varA * varB);
  return Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
}

/** 形状项：Pearson 截断到 [0, 1]，便于用阈值直接表达「形状至少多像」 */
export function shapeSimilarity(a: readonly number[], b: readonly number[]): number {
  return Math.max(0, pearson(a, b));
}

/** 幅度项：两窗口累计涨幅的相对差，映射到 [0, 1] */
export function amplitudeSimilarity(currentCloses: readonly number[], candidateCloses: readonly number[]): number {
  const currentReturn = windowReturn(currentCloses);
  const candidateReturn = windowReturn(candidateCloses);
  const denominator = Math.max(Math.abs(currentReturn), Math.abs(candidateReturn), 0.02);
  return 1 - Math.min(1, Math.abs(currentReturn - candidateReturn) / denominator);
}

/** 波动率项：两窗口日收益标准差的相对差，映射到 [0, 1] */
export function volatilitySimilarity(currentCloses: readonly number[], candidateCloses: readonly number[]): number {
  const currentVol = windowVolatility(currentCloses);
  const candidateVol = windowVolatility(candidateCloses);
  const denominator = Math.max(currentVol, candidateVol, 0.005);
  return 1 - Math.min(1, Math.abs(currentVol - candidateVol) / denominator);
}

/**
 * 计算相似度综合分
 *
 * `score = 0.7 × shape + 0.2 × amp + 0.1 × vol`，权重固定，避免多通道权重不可解释。
 * 调用方仍需用 `shapeSimilarity >= minShapeSimilarity` 做硬门槛。
 */
export function scoreSimilarity(
  currentCloses: readonly number[],
  candidateCloses: readonly number[]
): SimilarityScore {
  const currentNormalized = normalizeWindow(currentCloses);
  const candidateNormalized = normalizeWindow(candidateCloses);
  const shape = shapeSimilarity(currentNormalized, candidateNormalized);
  const amplitude = amplitudeSimilarity(currentCloses, candidateCloses);
  const volatility = volatilitySimilarity(currentCloses, candidateCloses);
  const score = 0.7 * shape + 0.2 * amplitude + 0.1 * volatility;
  return {
    score: Math.max(0, Math.min(1, score)),
    shapeSimilarity: shape,
    amplitudeDiff: Math.abs(windowReturn(currentCloses) - windowReturn(candidateCloses)),
    volatilityDiff: Math.abs(windowVolatility(currentCloses) - windowVolatility(candidateCloses)),
  };
}

/** 从 K 线区间取收盘价（不分配数组，供滑窗扫描使用） */
function closeAt(bars: readonly SimilarityBar[], index: number): number {
  const close = bars[index].close;
  if (close === null || !Number.isFinite(close) || close <= 0) {
    throw new Error(`第 ${index + 1} 根 K 线收盘价无效`);
  }
  return close;
}

/**
 * 直接从 K 线区间计算相似度（滑窗扫描专用）
 *
 * 与 `scoreSimilarity` 语义完全一致，但不为每个窗口分配归一化数组：
 * Pearson 对整体缩放不变，因此可直接用原始收盘价计算形状项。
 * 全市场扫描会调用上千万次，避免逐窗口分配是控制内存峰值的必要手段。
 */
export function scoreSimilarityWindow(
  currentCloses: readonly number[],
  bars: readonly SimilarityBar[],
  startIndex: number,
  length: number
): SimilarityScore {
  if (currentCloses.length !== length || length < 2) {
    throw new Error(`窗口长度不匹配：期望 ${length}，实际 ${currentCloses.length}`);
  }

  // 形状项：Pearson（对缩放不变）
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < length; i++) {
    sumA += currentCloses[i];
    sumB += closeAt(bars, startIndex + i);
  }
  const meanA = sumA / length;
  const meanB = sumB / length;
  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < length; i++) {
    const b = closeAt(bars, startIndex + i);
    const da = currentCloses[i] - meanA;
    const db = b - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }
  const correlation = varA <= 0 || varB <= 0 ? 0 : cov / Math.sqrt(varA * varB);
  const shape = Math.max(0, Math.min(1, Number.isFinite(correlation) ? correlation : 0));

  // 幅度项与波动率项：直接按区间计算，不建数组
  const first = closeAt(bars, startIndex);
  const last = closeAt(bars, startIndex + length - 1);
  const candidateReturn = last / first - 1;
  const currentReturn = windowReturn(currentCloses);
  const amplitudeDiff = Math.abs(currentReturn - candidateReturn);
  const amplitude =
    1 - Math.min(1, amplitudeDiff / Math.max(Math.abs(currentReturn), Math.abs(candidateReturn), 0.02));

  let returnSum = 0;
  for (let i = 1; i < length; i++) {
    returnSum += closeAt(bars, startIndex + i) / closeAt(bars, startIndex + i - 1) - 1;
  }
  const returnMean = returnSum / (length - 1);
  let variance = 0;
  for (let i = 1; i < length; i++) {
    const r = closeAt(bars, startIndex + i) / closeAt(bars, startIndex + i - 1) - 1;
    variance += (r - returnMean) * (r - returnMean);
  }
  const candidateVol = Math.sqrt(variance / (length - 1));
  const currentVol = windowVolatility(currentCloses);
  const volatilityDiff = Math.abs(currentVol - candidateVol);
  const volatility =
    1 - Math.min(1, volatilityDiff / Math.max(currentVol, candidateVol, 0.005));

  return {
    score: Math.max(0, Math.min(1, 0.7 * shape + 0.2 * amplitude + 0.1 * volatility)),
    shapeSimilarity: shape,
    amplitudeDiff,
    volatilityDiff,
  };
}

/** 候选窗口枚举参数 */
export interface CandidateWindowOptions {
  /** 窗口长度（K 线根数） */
  windowLength: number;
  /** 最大后续周期，窗口右端之后必须留足这么多根 */
  maxHorizon: number;
  /** 当前形态窗口（与其重叠的候选一律排除） */
  current: CandidateWindow;
  /** 允许的最早窗口起始索引（含），由 `rangeStart` 换算 */
  minStartIndex?: number;
}

/**
 * 枚举合法候选窗口（design D5 的 6 条约束）
 *
 * 1. 窗口内根数恰好 `windowLength`（按 bar 计）
 * 2. 窗口右端之后至少存在 `maxHorizon` 根
 * 3. 与当前窗口时间上不重叠
 * 4. 首尾日历跨度 ≤ `windowLength × 3` 天
 * 5. 窗口之前至少有 `windowLength + maxHorizon` 根历史
 * 6. 窗口起点不早于 `minStartIndex`
 */
export function enumerateCandidateWindows(
  bars: readonly SimilarityBar[],
  options: CandidateWindowOptions
): CandidateWindow[] {
  const { windowLength, maxHorizon, current } = options;
  const minStartIndex = options.minStartIndex ?? 0;
  if (windowLength < 2) {
    return [];
  }

  const windows: CandidateWindow[] = [];
  const lastStart = bars.length - windowLength - maxHorizon;
  const firstAllowedStart = Math.max(windowLength + maxHorizon, minStartIndex);

  for (let start = firstAllowedStart; start <= lastStart; start++) {
    const end = start + windowLength - 1;
    // 与当前窗口重叠 → 排除（含首尾相接以外的任意相交）
    if (start <= current.endIndex && end >= current.startIndex) {
      continue;
    }

    let valid = true;
    for (let i = start; i <= end; i++) {
      const close = bars[i].close;
      if (close === null || !Number.isFinite(close) || close <= 0) {
        valid = false;
        break;
      }
    }
    if (!valid) {
      continue;
    }

    const startTime = Date.parse(`${bars[start].tradeDate}T00:00:00Z`);
    const endTime = Date.parse(`${bars[end].tradeDate}T00:00:00Z`);
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) {
      continue;
    }
    const spanDays = (endTime - startTime) / 86400000;
    if (spanDays > windowLength * 3) {
      continue;
    }

    windows.push({ startIndex: start, endIndex: end });
  }
  return windows;
}

/** 带索引与股票归属的候选（去重与截断的内部结构） */
export interface IndexedCandidate<T> {
  stockCode: string;
  startIndex: number;
  endIndex: number;
  score: number;
  data: T;
}

/** 两个等长窗口的时间重叠比例（按 K 线根数计） */
function overlapRatio(a: CandidateWindow, b: CandidateWindow): number {
  const overlap = Math.min(a.endIndex, b.endIndex) - Math.max(a.startIndex, b.startIndex) + 1;
  if (overlap <= 0) {
    return 0;
  }
  const shorter = Math.min(
    a.endIndex - a.startIndex + 1,
    b.endIndex - b.startIndex + 1
  );
  return shorter <= 0 ? 0 : overlap / shorter;
}

/**
 * 重叠样本去重（贪心 NMS，design D6）
 *
 * 按 `score` 降序（同分按结束日期升序、股票代码升序，保证确定性）贪心选取；
 * 与已选命中在时间上重叠比例 > `overlapRatio` 的候选被丢弃。跨股票天然不重叠。
 */
export function dedupeOverlappingHits<T>(
  candidates: readonly IndexedCandidate<T>[],
  overlapRatioLimit = 0.5
): IndexedCandidate<T>[] {
  const sorted = [...candidates].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.stockCode !== b.stockCode) return a.stockCode.localeCompare(b.stockCode);
    return a.startIndex - b.startIndex;
  });

  const accepted: IndexedCandidate<T>[] = [];
  const acceptedByStock = new Map<string, IndexedCandidate<T>[]>();
  for (const candidate of sorted) {
    const sameStock = acceptedByStock.get(candidate.stockCode) ?? [];
    const overlap = sameStock.some(
      selected => overlapRatio(selected, candidate) > overlapRatioLimit
    );
    if (overlap) {
      continue;
    }
    accepted.push(candidate);
    sameStock.push(candidate);
    acceptedByStock.set(candidate.stockCode, sameStock);
  }
  return accepted;
}

/**
 * 行业排序加权分
 *
/** 可排序的命中（结构约束，避免与具体契约耦合） */
export interface RankableHit {
  stockCode: string;
  endDate: string;
  score: number;
}

/**
 * 稳定排序：`score` 降序 → 窗口结束日期升序 → 代码升序
 *
 * 返回新数组，不修改入参；行业标记不参与排序。
 */
export function sortHits<T extends RankableHit>(hits: readonly T[]): T[] {
  return [...hits].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.endDate !== b.endDate) return a.endDate < b.endDate ? -1 : 1;
    return a.stockCode.localeCompare(b.stockCode);
  });
}

/** Top-K 截断结果 */
export interface TopKResult<T> {
  items: T[];
  truncated: boolean;
}

/** 按已排序顺序截断到 `topK` 并给出截断标记 */
export function truncateTopK<T>(sortedHits: readonly T[], topK: number): TopKResult<T> {
  const limit = Math.max(1, Math.floor(topK));
  if (sortedHits.length <= limit) {
    return { items: [...sortedHits], truncated: false };
  }
  return { items: sortedHits.slice(0, limit), truncated: true };
}
