/**
 * 形态预测离线训练数据导出（Node 侧）
 *
 * 只读打开行情库，按候选池口径 {排除基金与北交所、保留退市、不按 ST 过滤}
 * 与前复权口径，调用编译后的 `extractForecastFeatures` 导出 30 维 float32 特征与 10 日标签。
 *
 * 下采样（design D7）：
 * - 历史充足定义为 >= 250 根 K 线；训练池 = 候选池 ∩ 历史充足
 * - 同一交易日全市场按 hash(stockCode) 确定性抽样至每交易日 <= 200 个标的，保留全部交易日（周块）
 * - 同一标的同一交易日按窗口长度 {10,20,40} 各生成 1 个样本（视为 3 个样本）
 *
 * 输出目录 scripts/train-pattern-return-model/data/：
 * - features_shard_XXXX.bin（float32，N×30，行主序）
 * - labels_shard_XXXX.bin（float32，N）
 * - meta_shard_XXXX.json（count / windowLengths / splits / dates / codes）
 * - export_summary.json（口径计数、逐年样本数、时间切分边界、特征名）
 *
 * 运行前需先 `npm run build:electron` 生成 dist-electron/shared/analysis/forecastFeatures.js。
 */
import { createRequire } from 'module';
import { mkdirSync, writeFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import Database from 'better-sqlite3';

const require = createRequire(import.meta.url);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(scriptDir, '..', '..');
const featureModulePath = join(projectRoot, 'dist-electron', 'shared', 'analysis', 'forecastFeatures.js');
const typesModulePath = join(projectRoot, 'dist-electron', 'shared', 'analysis', 'forecastTypes.js');

if (!existsSync(featureModulePath) || !existsSync(typesModulePath)) {
  console.error('[export-data] 缺少编译后的特征模块，请先运行 npm run build:electron');
  process.exit(1);
}

const { extractForecastFeatures } = require(featureModulePath);
const {
  FORECAST_FEATURE_DIM,
  FORECAST_FEATURE_NAMES,
  FORECAST_HORIZON,
  FORECAST_MIN_PRIOR_BARS,
} = require(typesModulePath);

const DB_PATH = process.env.STOCKANALYZER_DB ?? join(homedir(), '.stockanalyzer', 'market_data.db');
const OUT_DIR = join(scriptDir, 'data');
const WINDOW_LENGTHS = [10, 20, 40];
const MIN_HISTORY_BARS = 250;
const MAX_STOCKS_PER_DAY = 200;
const SHARD_SIZE = 200000;
const TRAIN_END_YEAR = 2022;
const VAL_END_YEAR = 2024;

/** 与 shared/analysis/forwardReturn.ts hashStockCode 一致的 FNV-1a 32 位 */
function hashStockCode(code) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < code.length; i++) {
    hash ^= code.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** 与 shared/utils/securities.ts isFund 一致 */
function isFund(code) {
  return /^(5\d|1[568])/.test(code);
}

function splitOf(date) {
  const year = Number(date.slice(0, 4));
  if (year <= TRAIN_END_YEAR) return 'train';
  if (year <= VAL_END_YEAR) return 'val';
  return 'test';
}

/** 读取某标的的前复权 SimilarityBar 序列（口径与 readAdjustedDaily 一致） */
function readAdjustedBars(rawStmt, factorStmt, code) {
  const factorRows = factorStmt.all(code);
  if (factorRows.length === 0) return null;
  const factors = new Map();
  for (const row of factorRows) {
    const f = row.qfq_factor;
    if (typeof f === 'number' && Number.isFinite(f) && f > 0) {
      factors.set(row.trade_date, f);
    }
  }
  if (factors.size === 0) return null;

  const bars = [];
  for (const row of rawStmt.all(code)) {
    const factor = factors.get(row.trade_date);
    if (factor === undefined) continue;
    const close = row.close === null ? null : row.close * factor;
    const high = row.high === null ? null : row.high * factor;
    const low = row.low === null ? null : row.low * factor;
    if (close === null || !Number.isFinite(close) || close <= 0) continue;
    bars.push({
      tradeDate: row.trade_date,
      close,
      high,
      low,
      volume: row.volume,
    });
  }
  return bars.length >= MIN_HISTORY_BARS ? bars : null;
}

function main() {
  if (!existsSync(DB_PATH)) {
    console.error(`[export-data] 行情库不存在: ${DB_PATH}`);
    process.exit(1);
  }
  mkdirSync(OUT_DIR, { recursive: true });

  const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
  db.pragma('query_only = ON');

  // 候选池：排除基金与北交所，保留退市标的，不按 ST 过滤
  const allSecurities = db.prepare(
    "SELECT code, type, exchange FROM securities WHERE exchange != 'BJ'"
  ).all();
  const candidates = allSecurities.filter(row => !isFund(row.code) && row.type !== 'FUND');
  const codes = candidates.map(row => row.code);

  console.log(`[export-data] 候选池标的数: ${codes.length}`);

  const rawStmt = db.prepare(
    'SELECT trade_date, close, high, low, volume FROM kline_daily_raw WHERE stock_code = ? ORDER BY trade_date'
  );
  const factorStmt = db.prepare(
    'SELECT trade_date, qfq_factor FROM adjust_factors WHERE stock_code = ?'
  );

  // 第一遍：确定历史充足标的与每个交易日的候选标的（按 hash 排序取前 200）
  let historyEnough = 0;
  let skippedNoFactor = 0;
  let skippedInsufficientHistory = 0;
  const dayToCodes = new Map();

  for (const code of codes) {
    const bars = readAdjustedBars(rawStmt, factorStmt, code);
    if (bars === null) {
      // 区分因子缺失与历史不足
      const factorCount = factorStmt.all(code).length;
      if (factorCount === 0) skippedNoFactor += 1;
      else skippedInsufficientHistory += 1;
      continue;
    }
    historyEnough += 1;
    const priority = hashStockCode(code);
    for (let i = 0; i < bars.length; i++) {
      const date = bars[i].tradeDate;
      let list = dayToCodes.get(date);
      if (!list) {
        list = [];
        dayToCodes.set(date, list);
      }
      list.push({ code, priority });
    }
  }

  console.log(`[export-data] 历史充足(>=${MIN_HISTORY_BARS})标的数: ${historyEnough}`);
  console.log(`[export-data] 跳过: 复权因子缺失=${skippedNoFactor}, 历史不足=${skippedInsufficientHistory}`);
  console.log(`[export-data] 交集(候选池∩历史充足)标的数: ${historyEnough}`);

  const allowedByDay = new Map();
  for (const [date, list] of dayToCodes) {
    list.sort((a, b) => a.priority - b.priority || a.code.localeCompare(b.code));
    const allowed = new Set(list.slice(0, MAX_STOCKS_PER_DAY).map(item => item.code));
    allowedByDay.set(date, allowed);
  }
  console.log(`[export-data] 覆盖交易日数: ${allowedByDay.size}`);

  // 第二遍：对允许集合生成样本，按分片写 float32
  let shardIndex = 0;
  let featBuf = new Float32Array(SHARD_SIZE * FORECAST_FEATURE_DIM);
  let labelBuf = new Float32Array(SHARD_SIZE);
  let cursor = 0;
  let totalSamples = 0;
  const yearCounts = {};
  const splitCounts = { train: 0, val: 0, test: 0 };
  const windowCounts = { 10: 0, 20: 0, 40: 0 };
  const shardMeta = { count: 0, windowLengths: [], splits: [], dates: [], codes: [] };

  function flushShard() {
    if (shardMeta.count === 0) return;
    const prefix = `shard_${String(shardIndex).padStart(4, '0')}`;
    writeFileSync(join(OUT_DIR, `${prefix}_features.bin`), Buffer.from(featBuf.buffer, 0, shardMeta.count * FORECAST_FEATURE_DIM * 4));
    writeFileSync(join(OUT_DIR, `${prefix}_labels.bin`), Buffer.from(labelBuf.buffer, 0, shardMeta.count * 4));
    writeFileSync(join(OUT_DIR, `${prefix}_meta.json`), JSON.stringify(shardMeta));
    console.log(`[export-data] 写出 ${prefix}: ${shardMeta.count} 样本`);
    shardIndex += 1;
    featBuf = new Float32Array(SHARD_SIZE * FORECAST_FEATURE_DIM);
    labelBuf = new Float32Array(SHARD_SIZE);
    cursor = 0;
    Object.assign(shardMeta, { count: 0, windowLengths: [], splits: [], dates: [], codes: [] });
  }

  for (const code of codes) {
    const bars = readAdjustedBars(rawStmt, factorStmt, code);
    if (bars === null) continue;
    for (let endIndex = 0; endIndex < bars.length; endIndex++) {
      const endDate = bars[endIndex].tradeDate;
      const allowed = allowedByDay.get(endDate);
      if (!allowed || !allowed.has(code)) continue;
      // 10 日标签需要窗口之后第 10 根
      if (endIndex + FORECAST_HORIZON >= bars.length) continue;
      const baseClose = bars[endIndex].close;
      const futureClose = bars[endIndex + FORECAST_HORIZON].close;
      if (baseClose <= 0 || futureClose <= 0) continue;
      const label = futureClose / baseClose - 1;
      if (!Number.isFinite(label)) continue;

      const split = splitOf(endDate);
      const year = endDate.slice(0, 4);
      for (const windowLength of WINDOW_LENGTHS) {
        const startIndex = endIndex - windowLength + 1;
        if (startIndex < FORECAST_MIN_PRIOR_BARS) continue;
        let features;
        try {
          features = extractForecastFeatures(bars, { startIndex, endIndex });
        } catch {
          continue;
        }
        if (features.length !== FORECAST_FEATURE_DIM) continue;

        featBuf.set(features, cursor * FORECAST_FEATURE_DIM);
        labelBuf[cursor] = label;
        cursor += 1;
        shardMeta.count += 1;
        shardMeta.windowLengths.push(windowLength);
        shardMeta.splits.push(split);
        shardMeta.dates.push(endDate);
        shardMeta.codes.push(code);
        totalSamples += 1;
        yearCounts[year] = (yearCounts[year] ?? 0) + 1;
        splitCounts[split] += 1;
        windowCounts[windowLength] += 1;
        if (cursor >= SHARD_SIZE) flushShard();
      }
    }
  }
  flushShard();
  db.close();

  const summary = {
    dbPath: DB_PATH,
    featureDim: FORECAST_FEATURE_DIM,
    featureNames: FORECAST_FEATURE_NAMES,
    horizon: FORECAST_HORIZON,
    windowLengths: WINDOW_LENGTHS,
    candidatePool: codes.length,
    historyEnough,
    intersection: historyEnough,
    skippedNoFactor,
    skippedInsufficientHistory,
    maxStocksPerDay: MAX_STOCKS_PER_DAY,
    minHistoryBars: MIN_HISTORY_BARS,
    tradingDays: allowedByDay.size,
    totalSamples,
    shardCount: shardIndex,
    yearCounts,
    splitCounts,
    windowCounts,
    timeSplit: { trainEndYear: TRAIN_END_YEAR, valEndYear: VAL_END_YEAR },
  };
  writeFileSync(join(OUT_DIR, 'export_summary.json'), JSON.stringify(summary, null, 2));
  console.log('[export-data] 完成:', JSON.stringify({
    totalSamples, shardCount: shardIndex, splitCounts, windowCounts, tradingDays: allowedByDay.size,
  }));
}

main();
