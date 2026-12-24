/**
 * 形态相似性检索服务（主进程）
 *
 * 职责：
 * - 按 `scope` 逐股流式读取前复权日线，滑窗计算相似度，每股只保留 Top-N 后释放序列
 * - 在同一次遍历中顺带累计随机窗口基线（确定性抽样）
 * - 汇总排序 → 重叠去重（按 score）→ 同行业加权排序 → topK 截断
 * - 统计聚合与诊断信息收集
 *
 * 约束：
 * - 不新增表、不新增迁移；候选池与行业全部来自 `securities` 既有列
 * - 行业只用于「同行业 vs 非同行业」分组对照，不进入 `score`、不影响排序（design D13）
 * - 计算是同步的（better-sqlite3 同步驱动）；进度由回调推送，取消按检查点生效
 */
import fs from 'fs';
import path from 'path';
import type {
  BaselineComparison,
  BaselineStats,
  ForwardReturnSummary,
  PatternSimilarityHitContext,
  PatternSimilarityHitsPage,
  PatternSimilarityHitsQuery,
  PatternSimilarityProgress,
  PatternSimilarityRequest,
  PatternSimilarityResult,
  ResolvedPatternSimilarityRequest,
  SimilarityHit,
  TrendBucket,
} from '../../shared/types';
import { aggregateByCondition, aggregateHits, classifyMarketRegime, classifyTrend, classifyVolatility, classifyVolume } from '../../shared/analysis/context';
import {
  BASELINE_MIN_SAMPLE,
  BASELINE_PER_STOCK_CAP,
  compareIndustryPeers,
  compareToBaseline,
  downsamplePath,
  forwardReturns,
  mfeMae,
  percentile,
  selectBaselineWindows,
  summarize,
  type PathRisk,
} from '../../shared/analysis/forwardReturn';
import {
  dedupeOverlappingHits,
  enumerateCandidateWindows,
  normalizeWindow,
  scoreSimilarityWindow,
  sortHits,
  truncateTopK,
  type CandidateWindow,
  type IndexedCandidate,
  type SimilarityBar,
} from '../../shared/analysis/similarity';
import { extractForecastFeatures } from '../../shared/analysis/forecastFeatures';
import {
  loadForecastModel,
  predictForecast,
  type ForecastModel,
} from '../../shared/analysis/forecastModel';
import {
  FORECAST_FULL_PRIOR_BARS,
  FORECAST_HORIZON,
  type ForecastModelArtifact,
  type ForecastResult,
  type ForecastUnavailable,
} from '../../shared/analysis/forecastTypes';
import { isSameIndustry } from '../../shared/utils/securities';
import type { MarketDatabase } from '../marketDatabaseCore';
import {
  getSecurity,
  hasStName,
  listSimilarityCandidates,
  readAdjustedDaily,
} from './marketRepository';

/** run 返回的首页命中条数（其余按需分页读取） */
const HIT_PAGE_SIZE = 50;
/** 单次分页读取的条数上限 */
const MAX_HIT_PAGE_SIZE = 200;
/** 进度事件节流间隔（毫秒） */
const PROGRESS_THROTTLE_MS = 400;
/** 进度事件节流间隔（标的数） */
const PROGRESS_THROTTLE_STOCKS = 20;
/**
 * 本股范围的基线抽样上限
 *
 * 全市场受 perStockCap=50 约束是为了内存；本股只有一个序列，放宽到 300 才能凑够 100 条可用基线。
 */
const STOCK_SCOPE_BASELINE_CAP = 300;

/** 运行中的检索（用于取消） */
const activeRuns = new Map<string, { cancelled: boolean }>();

/** 模型产物路径（相对编译产物 dist-electron/electron/services 与源码 electron/services 均为 ../../shared/analysis/model） */
const FORECAST_MODEL_PATH = path.join(__dirname, '..', '..', 'shared', 'analysis', 'model', 'pattern-return-forecast.v1.json');

/** worker 内模块作用域缓存：每次检索新建 worker，天然不跨请求缓存旧版本 */
let cachedForecastModel: ForecastModel | ForecastUnavailable | null = null;

/** 读取并校验模型产物；缺失或损坏时返回可读降级信息 */
function loadForecastModelOnce(artifactOverride?: unknown): ForecastModel | ForecastUnavailable {
  if (artifactOverride !== undefined) {
    return loadForecastModel(artifactOverride);
  }
  if (cachedForecastModel) {
    return cachedForecastModel;
  }
  let artifact: unknown;
  try {
    artifact = JSON.parse(fs.readFileSync(FORECAST_MODEL_PATH, 'utf8'));
  } catch {
    cachedForecastModel = { code: 'MODEL_MISSING', reason: '预测模型产物缺失或无法解析' };
    return cachedForecastModel;
  }
  cachedForecastModel = loadForecastModel(artifact);
  return cachedForecastModel;
}

/** 计算当前形态的 10 日收益预测（任何失败只降级 forecast，不影响检索） */
function computeForecast(
  bars: readonly SimilarityBar[],
  window: CandidateWindow,
  windowLength: number,
  baselineWinRate: number | null,
  artifactOverride?: unknown
): ForecastResult {
  const model = loadForecastModelOnce(artifactOverride);
  const fromModel = (artifact: ForecastModelArtifact | null): Pick<ForecastResult, 'modelVersion' | 'trainedUntil' | 'evalSummary'> => ({
    modelVersion: artifact?.modelVersion ?? null,
    trainedUntil: artifact?.trainedUntil ?? null,
    evalSummary: artifact?.evalSummary ?? null,
  });

  if ('code' in model) {
    return {
      available: false,
      prediction: null,
      unavailable: model,
      ...fromModel(null),
    };
  }

  let features: number[];
  try {
    features = extractForecastFeatures(bars, window);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      available: false,
      prediction: null,
      unavailable: { code: 'INSUFFICIENT_HISTORY', reason },
      ...fromModel(model.artifact),
    };
  }

  const prediction = predictForecast(model, features, windowLength);
  if ('code' in prediction) {
    return {
      available: false,
      prediction: null,
      unavailable: prediction,
      ...fromModel(model.artifact),
    };
  }

  const winRateDelta =
    prediction.winRate !== null && baselineWinRate !== null
      ? prediction.winRate - baselineWinRate
      : null;

  return {
    available: true,
    prediction: { ...prediction, winRateDelta },
    unavailable: null,
    ...fromModel(model.artifact),
  };
}

/**
 * 最近一次检索的命中缓存（仅保留 1 份）
 *
 * 分页接口从中按偏移取明细；不缓存多份，避免长驻内存。
 */
let lastRun: {
  requestId: string;
  request: ResolvedPatternSimilarityRequest;
  hits: SimilarityHit[];
} | null = null;

/** 取消指定检索；不存在时静默忽略（可能是已结束的请求） */
export function cancelPatternSimilarity(requestId: string): void {
  const run = activeRuns.get(requestId);
  if (run) {
    run.cancelled = true;
  }
}

/** 把行情行裁剪为检索所需的最小结构 */
function toSimilarityBars(rows: ReturnType<typeof readAdjustedDaily>): SimilarityBar[] {
  return rows.map(row => ({
    tradeDate: row.tradeDate,
    close: row.close,
    high: row.high,
    low: row.low,
    volume: row.volume,
  }));
}

/** 截断到截止日（含），保持升序 */
function truncateToAsOf(bars: readonly SimilarityBar[], asOfDate: string): SimilarityBar[] {
  let endIndex = bars.length - 1;
  while (endIndex >= 0 && bars[endIndex].tradeDate > asOfDate) {
    endIndex -= 1;
  }
  return bars.slice(0, endIndex + 1);
}

/** `rangeStart` 换算为最小起始索引（找不到则返回 bars.length） */
function indexOfDate(bars: readonly SimilarityBar[], date: string): number {
  for (let i = 0; i < bars.length; i++) {
    if (bars[i].tradeDate >= date) {
      return i;
    }
  }
  return bars.length;
}

/** 解析请求缺省值 */
function resolveRequest(
  request: PatternSimilarityRequest,
  fallbackAsOfDate: string
): ResolvedPatternSimilarityRequest {
  const windowLength = Math.floor(request.windowLength ?? 20);
  if (!Number.isFinite(windowLength) || windowLength < 2) {
    throw new Error('窗口长度必须是大于等于 2 的整数');
  }

  const horizons = Array.from(
    new Set((request.horizons ?? [1, 3, 5, 10, 20]).map(value => Math.floor(value)))
  )
    .filter(value => Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);
  if (horizons.length === 0) {
    throw new Error('至少需要一个有效的后续周期');
  }

  // topK = 0 表示不截断（默认），仅显式 >0 时截断
  const topK = Math.max(0, Math.floor(request.topK ?? 0));
  // 默认 0.9：实测 0.6~0.8 的全市场命中量在数十万级，语义上只能算「走势同类」
  const minShapeSimilarity = Math.max(0, Math.min(1, request.minShapeSimilarity ?? 0.9));


  return {
    requestId: request.requestId && request.requestId.trim() !== ''
      ? request.requestId
      : `ps-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    stockCode: request.stockCode,
    asOfDate: request.asOfDate ?? fallbackAsOfDate,
    windowLength,
    scope: request.scope ?? 'market',
    minShapeSimilarity,
    topK,
    horizons,
    rangeStart: request.rangeStart ?? null,
    includeInactive: request.includeInactive ?? true,
    industryMatchLevel: request.industryMatchLevel ?? 'primary',
  };
}

/** 扫描中的候选（未生成路径，最终命中才补） */
interface InternalHit {
  stockCode: string;
  stockName: string | null;
  industry: string | null;
  startIndex: number;
  endIndex: number;
  startDate: string;
  endDate: string;
  score: number;
  shapeSimilarity: number;
  amplitudeDiff: number;
  volatilityDiff: number;
  context: PatternSimilarityHitContext;
  forwardReturns: Array<number | null>;
  risk: PathRisk;
  /** 后续路径（扫描时就地降采样，分页不再回库） */
  path: number[];
}

/** 运行参数 */
export interface PatternSimilarityRunOptions {
  db: MarketDatabase;
  request: PatternSimilarityRequest;
  /** 进度回调（已按时间/标的数节流） */
  onProgress?: (progress: PatternSimilarityProgress) => void;
  /** 外部取消检查（每个标的扫描前调用一次） */
  shouldCancel?: () => boolean;
  /** 时钟（便于测试） */
  now?: () => number;
  /** 预测模型产物覆盖（仅测试注入；运行时省略则从磁盘加载） */
  forecastArtifact?: unknown;
}

/** 累计基线样本 */
function appendBaseline(
  target: Map<number, number[]>,
  horizons: readonly number[],
  values: ReadonlyArray<number | null>
): void {
  for (let i = 0; i < horizons.length; i++) {
    const value = values[i];
    if (value === null || !Number.isFinite(value)) {
      continue;
    }
    const list = target.get(horizons[i]) ?? [];
    list.push(value);
    target.set(horizons[i], list);
  }
}

/** 生成基线统计 */
function buildBaselineStats(
  overall: Map<number, number[]>,
  byTrend: Map<TrendBucket, Map<number, number[]>>,
  horizons: readonly number[]
): BaselineStats {
  // 有效样本取各周期的最小值：任一周期不足门槛都不应宣称基线可用
  let sampleSize = Number.POSITIVE_INFINITY;
  for (const horizon of horizons) {
    const count = (overall.get(horizon) ?? []).length;
    sampleSize = Math.min(sampleSize, count);
  }
  if (!Number.isFinite(sampleSize)) {
    sampleSize = 0;
  }
  const available = sampleSize >= BASELINE_MIN_SAMPLE;

  const overallStats: ForwardReturnSummary[] = horizons.map(horizon =>
    summarize(overall.get(horizon) ?? [], horizon)
  );

  const trendStats: Array<{ bucket: TrendBucket; stats: ForwardReturnSummary[] }> = [];
  for (const bucket of ['up', 'down', 'flat'] as TrendBucket[]) {
    const group = byTrend.get(bucket);
    if (!group) {
      continue;
    }
    trendStats.push({
      bucket,
      stats: horizons.map(horizon => summarize(group.get(horizon) ?? [], horizon)),
    });
  }

  return {
    available,
    sampleSize,
    sampling: {
      method: 'deterministic-stride',
      perStockCap: BASELINE_PER_STOCK_CAP,
      seedRule: 'hash(stockCode)',
    },
    overall: available ? overallStats : overallStats.map(stat => ({
      ...stat,
      mean: null,
      median: null,
      winRate: null,
      p10: null,
      p25: null,
      p75: null,
      p90: null,
      mfe: null,
      mae: null,
      mfeDay: null,
      maeDay: null,
      insufficientSample: true,
    })),
    byTrend: available ? trendStats : [],
  };
}

/**
 * 执行一次形态相似性检索
 *
 * @throws 当前标的无可用复权序列、K 线不足窗口长度等可读错误（不静默返回空结果）
 */
export function runPatternSimilarity(options: PatternSimilarityRunOptions): PatternSimilarityResult {
  const { db, onProgress } = options;
  const clock = options.now ?? (() => Date.now());
  const startedAt = clock();

  // ---------- 当前形态 ----------
  const rawCurrent = readAdjustedDaily(db, options.request.stockCode, 'qfq');
  if (rawCurrent.length === 0) {
    throw new Error('该标的没有可用的前复权行情数据（复权因子缺失或未入库）');
  }
  const currentBarsAll = toSimilarityBars(rawCurrent);
  const request = resolveRequest(options.request, currentBarsAll[currentBarsAll.length - 1].tradeDate);
  const currentBars = truncateToAsOf(currentBarsAll, request.asOfDate);
  if (currentBars.length < request.windowLength) {
    throw new Error(`该标的在 ${request.asOfDate} 之前的 K 线不足 ${request.windowLength} 根`);
  }

  const currentWindow: CandidateWindow = {
    startIndex: currentBars.length - request.windowLength,
    endIndex: currentBars.length - 1,
  };
  const currentCloses: number[] = [];
  for (let i = currentWindow.startIndex; i <= currentWindow.endIndex; i++) {
    const close = currentBars[i].close;
    if (close === null || !Number.isFinite(close) || close <= 0) {
      throw new Error('当前形态窗口包含无效收盘价，无法计算相似度');
    }
    currentCloses.push(close);
  }
  const currentNormalized = normalizeWindow(currentCloses);
  const maxHorizon = request.horizons[request.horizons.length - 1];

  const currentSecurity = getSecurity(db, request.stockCode);
  const currentIndustry = currentSecurity?.industry ?? null;

  // ---------- 候选池 ----------
  const pool = listSimilarityCandidates(db, { includeInactive: request.includeInactive });
  // 本股范围只看自身历史：不受全市场候选池口径（基金/北交所/ST）影响
  const candidates =
    request.scope === 'stock'
      ? currentSecurity
        ? [currentSecurity]
        : []
      : pool.items;

  const industryOf = new Map<string, string | null>();
  for (const item of pool.items) {
    industryOf.set(item.code, item.industry);
  }
  if (currentIndustry !== null) {
    industryOf.set(request.stockCode, currentIndustry);
  }

  const warnings: string[] = [];
  if (request.scope === 'market' && currentIndustry === null) {
    warnings.push('当前标的无行业数据，无法按同行业分组');
  }

  // ---------- 扫描 ----------
  const run = { cancelled: false };
  activeRuns.set(request.requestId, run);

  const collected: Array<IndexedCandidate<InternalHit>> = [];
  const baselineOverall = new Map<number, number[]>();
  const baselineByTrend = new Map<TrendBucket, Map<number, number[]>>();
  /**
   * 候选池等权日收益累计（日期 → 当日涨跌幅之和 / 家数）
   *
   * 扫描顺带累计，只用于「市场环境」分档；不构建超额基准，也不额外查库。
   */
  const marketDaily = new Map<string, { sum: number; count: number }>();

  let scannedStocks = 0;
  let scannedWindows = 0;
  let excludedNoFactor = 0;
  let excludedInsufficientHistory = 0;
  let truncatedByCancel = false;

  const total = candidates.length;
  let processed = 0;
  let lastEmitAt = 0;
  let lastEmitProcessed = 0;

  const emitProgress = (phase: 'scan' | 'aggregate', force = false): void => {
    if (!onProgress) {
      return;
    }
    const nowMs = clock();
    const dueByTime = nowMs - lastEmitAt >= PROGRESS_THROTTLE_MS;
    const dueByCount = processed - lastEmitProcessed >= PROGRESS_THROTTLE_STOCKS;
    if (!force && !dueByTime && !dueByCount) {
      return;
    }
    lastEmitAt = nowMs;
    lastEmitProcessed = processed;
    onProgress({
      requestId: request.requestId,
      phase,
      processed,
      total,
      percent: total === 0 ? 100 : Math.min(100, (processed / total) * 100),
    });
  };

  emitProgress('scan', true);

  try {
    for (const security of candidates) {
      if (run.cancelled || (options.shouldCancel?.() ?? false)) {
        truncatedByCancel = true;
        break;
      }

      processed += 1;
      scannedStocks += 1;

      let bars: SimilarityBar[];
      try {
        const rows = readAdjustedDaily(db, security.code, 'qfq');
        if (rows.length === 0) {
          excludedNoFactor += 1;
          emitProgress('scan');
          continue;
        }
        bars = truncateToAsOf(toSimilarityBars(rows), request.asOfDate);
      } catch {
        excludedNoFactor += 1;
        emitProgress('scan');
        continue;
      }

      // 历史长度不足：窗口前要有 windowLength + maxHorizon 根，窗口后要有 maxHorizon 根
      if (bars.length < request.windowLength * 2 + maxHorizon) {
        excludedInsufficientHistory += 1;
        emitProgress('scan');
        continue;
      }

      // 顺带累计市场等权日收益：每根 bar 一次加法，成本可忽略
      for (let i = 1; i < bars.length; i++) {
        const previous = bars[i - 1].close;
        const current = bars[i].close;
        if (previous === null || current === null || previous <= 0) {
          continue;
        }
        const date = bars[i].tradeDate;
        const entry = marketDaily.get(date) ?? { sum: 0, count: 0 };
        entry.sum += current / previous - 1;
        entry.count += 1;
        marketDaily.set(date, entry);
      }

      const minStartIndex = request.rangeStart ? indexOfDate(bars, request.rangeStart) : 0;
      // 「不与当前窗口重叠」只对当前标的成立：其他标的的索引位置与当前标的不是同一天，
      // 用锚点索引去排除会误删别的股票里恰好处在这些下标的窗口
      const stockCurrent: CandidateWindow =
        security.code === request.stockCode ? currentWindow : { startIndex: -1, endIndex: -1 };
      const windows = enumerateCandidateWindows(bars, {
        windowLength: request.windowLength,
        maxHorizon,
        current: stockCurrent,
        minStartIndex,
      });
      scannedWindows += windows.length;

      const local: Array<IndexedCandidate<InternalHit>> = [];
      for (const window of windows) {
        // 先只算分数：形状门槛淘汰的窗口不分配任何数组（全市场上千万次，直接影响内存峰值）
        let scored;
        try {
          scored = scoreSimilarityWindow(currentCloses, bars, window.startIndex, request.windowLength);
        } catch {
          continue;
        }
        if (scored.shapeSimilarity < request.minShapeSimilarity) {
          continue;
        }

        const closes: number[] = [];
        for (let i = window.startIndex; i <= window.endIndex; i++) {
          closes.push(bars[i].close as number);
        }

        const forward = forwardReturns(bars, window.endIndex, request.horizons);
        const risk = mfeMae(bars, window.endIndex, maxHorizon);
        // 扫描时 bars 就在手上，顺手算 path（20 个数字）；
        // 分页阶段不再回主进程读库，消除二次卡顿
        const path = downsamplePath(bars, window.endIndex, maxHorizon);

        const context: PatternSimilarityHitContext = {
          trend: classifyTrend(bars, window.startIndex),
          volatility: classifyVolatility(closes),
          volume: classifyVolume(bars, window.startIndex, window.endIndex),
          // 市场环境的等权序列要等扫描结束才完整，先占位，汇总阶段统一回填
          marketRegime: 'weak',
          isSt: hasStName(security.name),
        };

        local.push({
          stockCode: security.code,
          startIndex: window.startIndex,
          endIndex: window.endIndex,
          score: scored.score,
          data: {
            stockCode: security.code,
            stockName: security.name,
            industry: industryOf.get(security.code) ?? null,
            startIndex: window.startIndex,
            endIndex: window.endIndex,
            startDate: bars[window.startIndex].tradeDate,
            endDate: bars[window.endIndex].tradeDate,
            score: scored.score,
            shapeSimilarity: scored.shapeSimilarity,
            amplitudeDiff: scored.amplitudeDiff,
            volatilityDiff: scored.volatilityDiff,
            context,
            forwardReturns: forward,
            risk,
            path,
          },
        });
      }

      // 全量收集（不再按每股 Top-N 截断），随后释放该股序列
      for (const item of local) {
        collected.push(item);
      }

      // 随机窗口基线：与命中样本同口径（同 scope / 窗口 / asOfDate / 不与当前窗口重叠）
      const baselineWindows = selectBaselineWindows(
        bars,
        request.windowLength,
        maxHorizon,
        stockCurrent,
        security.code,
        request.scope === 'stock' ? STOCK_SCOPE_BASELINE_CAP : BASELINE_PER_STOCK_CAP
      );
      for (const window of baselineWindows) {
        const values = forwardReturns(bars, window.endIndex, request.horizons);
        appendBaseline(baselineOverall, request.horizons, values);
        const trend = classifyTrend(bars, window.startIndex);
        let group = baselineByTrend.get(trend);
        if (!group) {
          group = new Map<number, number[]>();
          baselineByTrend.set(trend, group);
        }
        appendBaseline(group, request.horizons, values);
      }

      emitProgress('scan');
    }
  } finally {
    activeRuns.delete(request.requestId);
  }

  emitProgress('aggregate', true);

  // ---------- 汇总：去重 → 加权排序 → 截断 ----------
  const deduped = dedupeOverlappingHits(collected);
  const internalHits = deduped.map(item => item.data);

  // 扫描结束后等权序列才完整：按日期升序累乘，并按窗口起点回看 20 个交易日判定市场环境
  const marketDates = Array.from(marketDaily.keys()).sort();
  const marketIndex = new Map<string, number>();
  const marketCumulative: number[] = [];
  let marketValue = 1;
  marketDates.forEach((date, index) => {
    const entry = marketDaily.get(date);
    if (entry && entry.count > 0) {
      marketValue *= 1 + entry.sum / entry.count;
    }
    marketIndex.set(date, index);
    marketCumulative.push(marketValue);
  });

  const regimeAt = (date: string): 'strong' | 'weak' => {
    const index = marketIndex.get(date);
    if (index === undefined || index < 20) {
      return 'weak';
    }
    const from = marketCumulative[index - 20];
    const to = marketCumulative[index];
    if (!Number.isFinite(from) || from <= 0) {
      return 'weak';
    }
    return classifyMarketRegime(to / from - 1);
  };

  const hits: SimilarityHit[] = internalHits.map(hit => {
    const industryPeer = isSameIndustry(
      currentIndustry,
      hit.industry,
      request.industryMatchLevel
    );
    return {
      stockCode: hit.stockCode,
      stockName: hit.stockName,
      startDate: hit.startDate,
      endDate: hit.endDate,
      score: hit.score,
      shapeSimilarity: hit.shapeSimilarity,
      amplitudeDiff: hit.amplitudeDiff,
      volatilityDiff: hit.volatilityDiff,
      industry: hit.industry,
      industryPeer,
      context: { ...hit.context, marketRegime: regimeAt(hit.startDate) },
      forwardReturns: hit.forwardReturns,
      path: hit.path,
      mfe: hit.risk.mfe,
      mae: hit.risk.mae,
      mfeDay: hit.risk.mfeDay,
      maeDay: hit.risk.maeDay,
    };
  });

  const sorted = sortHits(hits);
  const totalHits = sorted.length;
  const limited =
    request.topK > 0
      ? truncateTopK(sorted, request.topK)
      : { items: sorted, truncated: false };

  // 缓存全量命中与已解析请求，供分页接口按需取明细（路径在分页时生成）
  lastRun = { requestId: request.requestId, request, hits: limited.items };

  // ---------- 统计 ----------
  const aggregate = aggregateHits(limited.items, request.horizons);
  const byCondition: PatternSimilarityResult['byCondition'] = [];
  for (const dimension of ['trend', 'volatility', 'volume', 'marketRegime'] as const) {
    for (const group of aggregateByCondition(limited.items, dimension, request.horizons)) {
      byCondition.push(group);
    }
  }

  const baseline = buildBaselineStats(baselineOverall, baselineByTrend, request.horizons);

  // 预测基线胜率取自本次检索 baseline 的 10 日桶（horizons 不含 10 或基线不可用时为 null）
  const baseline10 = baseline.overall.find(stat => stat.horizon === FORECAST_HORIZON);
  const baselineWinRate = baseline.available && baseline10 ? baseline10.winRate : null;
  const forecast = computeForecast(
    currentBars,
    currentWindow,
    request.windowLength,
    baselineWinRate,
    options.forecastArtifact
  );
  if (!forecast.available && forecast.unavailable) {
    warnings.push(`10 日收益预测不可用：${forecast.unavailable.reason}`);
  } else if (forecast.available && currentWindow.startIndex < FORECAST_FULL_PRIOR_BARS) {
    warnings.push('当前形态窗口之前不足 60 根 K 线，量比与 60 日高低点按可用区段计算');
  }

  const comparison: BaselineComparison[] = [];
  if (baseline.available) {
    comparison.push(...compareToBaseline(aggregate, baselineOverall, 'overall'));
    for (const group of baseline.byTrend) {
      const hitGroup = aggregateByCondition(limited.items, 'trend', request.horizons).find(
        item => item.bucket === group.bucket
      );
      if (!hitGroup) {
        continue;
      }
      const values = baselineByTrend.get(group.bucket);
      if (!values) {
        continue;
      }
      comparison.push(...compareToBaseline(hitGroup.stats, values, group.bucket));
    }
  }

  if (!baseline.available) {
    warnings.push(`随机基线有效样本不足 ${BASELINE_MIN_SAMPLE}，未提供基线对照`);
  }
  if (truncatedByCancel) {
    warnings.push('检索已取消，结果不完整');
  }
  if (limited.truncated) {
    warnings.push(`命中结果已截断至前 ${request.topK} 条`);
  }
  if (excludedNoFactor > 0) {
    warnings.push(`${excludedNoFactor} 只标的因前复权因子缺失被排除`);
  }
  if (excludedInsufficientHistory > 0) {
    warnings.push(`${excludedInsufficientHistory} 只标的历史长度不足被排除`);
  }

  const industryComparison = compareIndustryPeers(limited.items, request.horizons);
  const hitsSameIndustry = limited.items.filter(hit => hit.industryPeer).length;
  const hitsMissingIndustry = limited.items.filter(
    hit => hit.industry === null || hit.industry === ''
  ).length;
  const hitsOtherIndustry = limited.items.length - hitsSameIndustry - hitsMissingIndustry;

  return {
    request,
    current: {
      stockCode: request.stockCode,
      stockName: currentSecurity?.name ?? null,
      industry: currentIndustry,
      startDate: currentBars[currentWindow.startIndex].tradeDate,
      endDate: currentBars[currentWindow.endIndex].tradeDate,
      closeSeries: currentNormalized,
    },
    hits: limited.items.slice(0, HIT_PAGE_SIZE),
    totalHits,
    hitPageSize: HIT_PAGE_SIZE,
    aggregate,
    byCondition,
    industryComparison,
    baseline,
    comparison,
    forecast,
    diagnostics: {
      scannedStocks,
      scannedWindows,
      excludedNoFactor,
      excludedInsufficientHistory,
      excludedFund: pool.excludedFund,
      excludedBj: pool.excludedBj,
      baselineSamples: baseline.sampleSize,
      hitsSameIndustry,
      hitsOtherIndustry,
      hitsMissingIndustry,
      elapsedMs: clock() - startedAt,
      truncated: limited.truncated || truncatedByCancel,
    },
    warnings,
  };
}

/** 分页读取命中明细的参数（路径已预计算，不再回库） */
export interface PatternSimilarityHitsOptions {
  query: PatternSimilarityHitsQuery;
}

/**
 * 按偏移读取命中明细
 *
 * 只读取最近一次检索的缓存，不重新扫描；path 已在扫描阶段预计算，
 * 这里是纯内存切片。缓存失效（进程重启或已发起新检索）时抛可读错误。
 */
export function readPatternSimilarityHits(options: PatternSimilarityHitsOptions): PatternSimilarityHitsPage {
  const { query } = options;
  const run = lastRun;
  if (!run || run.requestId !== query.requestId) {
    throw new Error('检索结果已失效（进程重启或已发起新检索），请重新检索');
  }
  const total = run.hits.length;
  const offset = Math.max(0, Math.floor(query.offset));
  const limit = Math.max(1, Math.min(MAX_HIT_PAGE_SIZE, Math.floor(query.limit ?? HIT_PAGE_SIZE)));
  const page = run.hits.slice(offset, offset + limit);
  return {
    requestId: run.requestId,
    offset,
    total,
    items: page,
  };
}

/**
 * 主进程侧登记一次检索结果（worker 模式专用）
 *
 * worker 完成后把 `result.request` 与全量命中交给主进程，
 * 使 `analysis:pattern-similarity:hits` 分页通道照常工作。
 */
export function registerLastRun(request: ResolvedPatternSimilarityRequest, hits: SimilarityHit[]): void {
  lastRun = { requestId: request.requestId, request, hits };
}

/** 读取 worker 内最近一次检索的全量命中（worker 完成后回传用） */
export function getLastRunHits(): SimilarityHit[] | null {
  return lastRun ? lastRun.hits : null;
}
