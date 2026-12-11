/**
 * 全市场行情库仓储层：证券、日历、原始日线、复权因子、派生周期、任务状态、质量记录
 *
 * 所有 SQL 只允许访问传入的行情库句柄，禁止混用业务库连接。
 * 表名一律来自白名单映射常量，禁止拼接外部输入。
 */

import type {
  MarketKlineAdjust,
  MarketKlineBar,
  MarketKlineQuery,
  SecuritiesDirectoryPage,
  SecuritiesDirectoryQuery,
  SuspensionDataState,
} from '../../shared/types';
import type { SqlValue } from '../sqliteEngine';
import { isFund } from '../../shared/utils/securities';
import {
  executeMarket,
  getMarketMeta,
  queryMarketRows,
  queryMarketValue,
  setMarketMeta,
  transactionMarket,
  type MarketDatabase,
} from '../marketDatabaseCore';
import {
  aggregateAdjustedBars,
  aggregateBars,
  periodStartOf,
  type MarketAdjustedPeriodBar,
  type MarketDailyBar,
  type MarketDerivedBar,
  type MarketPeriod,
} from './marketPeriod';
import type { MarketQualityIssue } from './marketQuality';
import {
  buildTaskKey,
  MARKET_LEVEL_KINDS,
  type MarketDataKind,
} from './marketSyncPolicy';
import {
  classifyIncrementalTasks,
  type ClassifiedIncrementalTask,
} from './marketSuspensionPolicy';

/** 交易所 */
export type MarketExchange = 'SH' | 'SZ' | 'BJ';

/** 证券代码来源 */
export type MarketCodeSource =
  | 'sse_name'
  | 'szse_name'
  | 'bse_name'
  | 'sse_delist'
  | 'szse_delist'
  | 'sdk_active'
  | 'manual';

/** 证券主数据写入项 */
export interface MarketSecurityInput {
  code: string;
  exchange: MarketExchange;
  name: string;
  listDate: string | null;
  delistDate: string | null;
  isActive: boolean;
  codeSource: MarketCodeSource;
  fetchedAt: number;
}

/** 证券类型：由代码经 `isFund()` 单一推导，不由来源填写 */
export type MarketSecurityType = 'STOCK' | 'FUND';

/** 证券主数据读取行 */
export interface MarketSecurityRow {
  code: string;
  exchange: MarketExchange;
  name: string;
  type: MarketSecurityType;
  /** 当前行业分类；未同步或确认无行业时为 null */
  industry: string | null;
  listDate: string | null;
  delistDate: string | null;
  isActive: boolean;
  codeSource: MarketCodeSource;
}

/** 任务状态 */
export type MarketTaskStatus = 'pending' | 'running' | 'success' | 'failed' | 'disabled';

/** 任务读取行 */
export interface MarketTaskRow {
  taskKey: string;
  stockCode: string | null;
  dataKind: MarketDataKind;
  lastSuccessDate: string | null;
  status: MarketTaskStatus;
  retryCount: number;
  nextRetryAt: number | null;
  lastError: string | null;
}

/** 任务状态计数 */
export interface MarketTaskCounts {
  total: number;
  pending: number;
  running: number;
  success: number;
  failed: number;
  disabled: number;
}

/** 停牌事件读取行 */
export interface SuspensionEventRow {
  stockCode: string;
  suspendDate: string;
  expectedResumeDate: string | null;
  actualResumeDate: string | null;
  reason: string | null;
  source: string;
  sourceUpdatedAt: number | null;
  fetchedAt: number;
  updatedAt: number;
}

/** 停牌事件写入项 */
export interface SuspensionEventInput {
  code: string;
  suspendDate: string;
  expectedResumeDate: string | null;
  actualResumeDate: string | null;
  reason: string | null;
  sourceUpdatedAt: number | null;
}

/** 停复牌刷新元数据 */
export interface MarketSuspensionMeta {
  syncedThrough: string | null;
  syncedAt: number | null;
  lastError: string | null;
}

/** 停复牌 meta 键 */
export const SUSPENSION_META_SYNCED_THROUGH = 'suspension_synced_through';
export const SUSPENSION_META_SYNCED_AT = 'suspension_synced_at';
export const SUSPENSION_META_LAST_ERROR = 'suspension_last_error';

/** 派生周期表名白名单 */
const DERIVED_TABLES: Record<MarketPeriod, string> = {
  weekly: 'kline_weekly_raw',
  monthly: 'kline_monthly_raw',
};

/** 派生数据源标识 */
export const DERIVED_SOURCE = 'derived:kline_daily_raw';
/** 因子数据源标识 */
export const FACTOR_SOURCE = 'derived:sohu_hisHq';
/** Pseudo code 占位（证券名缺失时） */
export const UNKNOWN_SECURITY_NAME = '未知证券';

/** 代码来源优先级：manual > 退市清单 > 交易所在市名录 > sdk 兜底 */
const CODE_SOURCE_RANK: Record<MarketCodeSource, number> = {
  manual: 4,
  sse_delist: 3,
  szse_delist: 3,
  sse_name: 2,
  szse_name: 2,
  bse_name: 2,
  sdk_active: 1,
};

/**
 * 按来源优先级合并单条证券记录
 * @param existing 库内已有记录（无则 null）
 * @param incoming 新来源记录
 * @returns 合并后的记录；若新来源优先级更低则返回 null（不覆盖）
 */
export function mergeSecurityRecord(
  existing: MarketSecurityRow | null,
  incoming: MarketSecurityInput
): MarketSecurityRow | null {
  // 类型只由代码推导，来源不参与，避免基金被写成 STOCK
  const type: MarketSecurityType = isFund(incoming.code) ? 'FUND' : 'STOCK';
  if (!existing) {
    return {
      code: incoming.code,
      exchange: incoming.exchange,
      name: incoming.name.trim() !== '' ? incoming.name.trim() : incoming.code,
      type,
      // 证券池同步不涉及行业，新记录从空行业开始，由行业同步补齐
      industry: null,
      listDate: incoming.listDate,
      delistDate: incoming.delistDate,
      isActive: incoming.isActive,
      codeSource: incoming.codeSource,
    };
  }

  const incomingRank = CODE_SOURCE_RANK[incoming.codeSource];
  const existingRank = CODE_SOURCE_RANK[existing.codeSource];
  if (incomingRank < existingRank) {
    return null;
  }

  return {
    code: incoming.code,
    exchange: incoming.exchange,
    name:
      incoming.name.trim() !== ''
        ? incoming.name.trim()
        : existing.name !== ''
          ? existing.name
          : incoming.code,
    type,
    // 行业由独立同步维护，合并证券池时保留原值，不因来源覆盖而丢失
    industry: existing.industry,
    // 低优先级来源只能补空字段，不能清空已有日期
    listDate: incoming.listDate ?? existing.listDate,
    delistDate: incoming.delistDate ?? existing.delistDate,
    // 同优先级或更高优先级来源决定在市状态；低优先级不会走到这里
    isActive: incoming.isActive,
    codeSource: incoming.codeSource,
  };
}

/** 批量来源包 */
export interface MarketSecurityBatch {
  codeSource: MarketCodeSource;
  rows: Array<Omit<MarketSecurityInput, 'codeSource' | 'fetchedAt'>>;
}

/**
 * 按 manual > 退市清单 > 交易所名录 > sdk 的优先级合并多来源证券池
 * @param existing 库内已有证券（code → 行）
 * @param batches 来源批次（调用方按任意顺序传入，本函数按优先级应用）
 * @param fetchedAt 抓取时间（epoch 秒）
 * @returns 需要写入的完整记录（已去重）
 */
export function mergeSecurityBatches(
  existing: ReadonlyMap<string, MarketSecurityRow>,
  batches: readonly MarketSecurityBatch[],
  fetchedAt: number
): MarketSecurityInput[] {
  const merged = new Map<string, MarketSecurityRow>();
  existing.forEach((row, code) => {
    merged.set(code, row);
  });

  // 按来源优先级从低到高应用，高优先级来源最终覆盖
  const sorted = [...batches].sort(
    (left, right) => CODE_SOURCE_RANK[left.codeSource] - CODE_SOURCE_RANK[right.codeSource]
  );

  for (const batch of sorted) {
    for (const row of batch.rows) {
      const incoming: MarketSecurityInput = { ...row, codeSource: batch.codeSource, fetchedAt };
      const current = merged.get(row.code) ?? null;
      const next = mergeSecurityRecord(current, incoming);
      if (next) {
        merged.set(row.code, next);
      }
    }
  }

  return Array.from(merged.values()).map(row => ({ ...row, fetchedAt }));
}

/**
 * 写入证券主数据（UPSERT）
 *
 * `type` 由 `isFund(code)` 推导后参数化写入，重复同步不会把基金改写为 `STOCK`。
 */
export function saveSecurities(
  db: MarketDatabase,
  rows: readonly MarketSecurityInput[],
  now: number = Math.floor(Date.now() / 1000)
): void {
  transactionMarket(() => {
    for (const row of rows) {
      executeMarket(
        `INSERT INTO securities
           (code, exchange, name, type, list_date, delist_date, is_active, code_source, fetched_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(code) DO UPDATE SET
           exchange = excluded.exchange,
           name = excluded.name,
           type = excluded.type,
           list_date = excluded.list_date,
           delist_date = excluded.delist_date,
           is_active = excluded.is_active,
           code_source = excluded.code_source,
           fetched_at = excluded.fetched_at,
           updated_at = excluded.updated_at`,
        [
          row.code,
          row.exchange,
          row.name,
          isFund(row.code) ? 'FUND' : 'STOCK',
          row.listDate,
          row.delistDate,
          row.isActive ? 1 : 0,
          row.codeSource,
          row.fetchedAt,
          now,
        ],
        db
      );
    }
  }, db);
}

/** 读取全部证券（可选仅在市） */
export function listSecurities(
  db: MarketDatabase,
  options: { activeOnly?: boolean } = {}
): MarketSecurityRow[] {
  const where = options.activeOnly ? 'WHERE is_active = 1' : '';
  const rows = queryMarketRows(
    `SELECT code, exchange, name, type, industry, list_date, delist_date, is_active, code_source
     FROM securities ${where} ORDER BY code`,
    [],
    db
  );
  return rows.map(toSecurityRow);
}

/** 读取单只证券 */
export function getSecurity(db: MarketDatabase, code: string): MarketSecurityRow | null {
  const rows = queryMarketRows(
    `SELECT code, exchange, name, type, industry, list_date, delist_date, is_active, code_source
     FROM securities WHERE code = ?`,
    [code],
    db
  );
  return rows.length > 0 ? toSecurityRow(rows[0]) : null;
}

/** 证券总数 */
export function countSecurities(db: MarketDatabase, activeOnly = false): number {
  const value = queryMarketValue<number>(
    `SELECT COUNT(*) FROM securities${activeOnly ? ' WHERE is_active = 1' : ''}`,
    [],
    db
  );
  return Number(value ?? 0);
}

/** 分页查询证券名录：关键字按代码/名称包含匹配，类型、交易所与在市状态可组合 */
export function searchSecurities(
  db: MarketDatabase,
  query: SecuritiesDirectoryQuery = {}
): SecuritiesDirectoryPage {
  const keyword = (query.keyword ?? '').trim();
  const type = query.type ?? 'ALL';
  const exchange = query.exchange ?? 'ALL';
  const status = query.status ?? 'active';
  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? 50;

  const conditions: string[] = [];
  const params: SqlValue[] = [];
  if (status === 'active') {
    conditions.push('is_active = 1');
  }
  if (type !== 'ALL') {
    conditions.push('type = ?');
    params.push(type);
  }
  if (exchange !== 'ALL') {
    conditions.push('exchange = ?');
    params.push(exchange);
  }
  if (keyword) {
    conditions.push('(code LIKE ? OR name LIKE ?)');
    const pattern = `%${keyword}%`;
    params.push(pattern, pattern);
  }
  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const totalValue = queryMarketValue<number>(
    `SELECT COUNT(*) FROM securities ${whereSql}`,
    params,
    db
  );
  const total = Number(totalValue ?? 0);
  const rows = queryMarketRows(
    `SELECT code, exchange, name, type, industry, list_date, delist_date, is_active, code_source
     FROM securities ${whereSql}
     ORDER BY code ASC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
    db
  );

  return { items: rows.map(toSecurityRow), total, page, pageSize };
}

function toSecurityRow(row: SqlValue[]): MarketSecurityRow {
  return {
    code: String(row[0]),
    exchange: String(row[1]) as MarketExchange,
    name: String(row[2]),
    type: (String(row[3]) === 'FUND' ? 'FUND' : 'STOCK') as MarketSecurityType,
    industry: row[4] === null || row[4] === undefined ? null : String(row[4]),
    listDate: row[5] === null ? null : String(row[5]),
    delistDate: row[6] === null ? null : String(row[6]),
    isActive: Number(row[7]) === 1,
    codeSource: String(row[8]) as MarketCodeSource,
  };
}

/**
 * 整表替换交易日历（单事务内先清空再写入），并记录来源与抓取时间
 * @param dates 源文件全部交易日（YYYY-MM-DD，含未来已公布日期）
 */
export function replaceTradingCalendar(
  db: MarketDatabase,
  dates: readonly string[],
  source: string,
  now: number = Math.floor(Date.now() / 1000)
): number {
  const unique = Array.from(
    new Set(dates.filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date)))
  ).sort();
  transactionMarket(() => {
    executeMarket('DELETE FROM trading_calendar', [], db);
    for (const date of unique) {
      executeMarket('INSERT INTO trading_calendar (trade_date) VALUES (?)', [date], db);
    }
    setMarketMeta({ calendar_source: source, calendar_synced_at: now }, db);
  }, db);
  return unique.length;
}

/** 读取全部交易日（升序） */
export function listTradingCalendar(db: MarketDatabase): string[] {
  return queryMarketRows('SELECT trade_date FROM trading_calendar ORDER BY trade_date', [], db).map(
    row => String(row[0])
  );
}

/** 严格校验 YYYY-MM-DD 日期字符串 */
function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * 批量 UPSERT 停牌事件。
 *
 * - 以 (stock_code, suspend_date) 幂等
 * - 已关闭事件不会被后续缺少 actual_resume_date 的记录重新打开
 * - 多个来源给出不同复牌日时保留更早的已确认日期
 * - 非法日期/代码直接抛错，避免脏数据污染覆盖判定
 */
export function upsertSuspensionEvents(
  db: MarketDatabase,
  events: readonly SuspensionEventInput[],
  source: string,
  now: number = Math.floor(Date.now() / 1000)
): number {
  if (events.length === 0) {
    return 0;
  }

  let modified = 0;
  transactionMarket(() => {
    const seen = new Set<string>();
    for (const event of events) {
      const code = event.code.trim();
      if (!/^\d{6}$/.test(code)) {
        throw new Error(`停牌事件股票代码非法: ${event.code}`);
      }
      if (!isIsoDate(event.suspendDate)) {
        throw new Error(`停牌事件起始日非法: ${event.suspendDate}`);
      }
      if (event.expectedResumeDate !== null && !isIsoDate(event.expectedResumeDate)) {
        throw new Error(`停牌事件预计复牌日非法: ${event.expectedResumeDate}`);
      }
      if (event.actualResumeDate !== null) {
        if (!isIsoDate(event.actualResumeDate)) {
          throw new Error(`停牌事件复牌日非法: ${event.actualResumeDate}`);
        }
        if (event.actualResumeDate < event.suspendDate) {
          throw new Error(`停牌事件复牌日早于起始日: ${code} ${event.suspendDate}`);
        }
      }

      const key = `${code}:${event.suspendDate}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);

      modified += executeMarket(
        `INSERT INTO suspension_events
           (stock_code, suspend_date, expected_resume_date, actual_resume_date,
            reason, source, source_updated_at, fetched_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(stock_code, suspend_date) DO UPDATE SET
           expected_resume_date = COALESCE(
             excluded.expected_resume_date,
             suspension_events.expected_resume_date
           ),
           actual_resume_date = CASE
             WHEN suspension_events.actual_resume_date IS NULL
               THEN excluded.actual_resume_date
             WHEN excluded.actual_resume_date IS NULL
               THEN suspension_events.actual_resume_date
             WHEN excluded.actual_resume_date < suspension_events.actual_resume_date
               THEN excluded.actual_resume_date
             ELSE suspension_events.actual_resume_date
           END,
           reason = COALESCE(excluded.reason, suspension_events.reason),
           source = excluded.source,
           source_updated_at = COALESCE(
             excluded.source_updated_at,
             suspension_events.source_updated_at
           ),
           fetched_at = excluded.fetched_at,
           updated_at = excluded.updated_at`,
        [
          code,
          event.suspendDate,
          event.expectedResumeDate,
          event.actualResumeDate,
          event.reason,
          source,
          event.sourceUpdatedAt,
          now,
          now,
        ],
        db
      );
    }
  }, db);
  return modified;
}

/** 读取停牌事件（可按是否仍打开过滤） */
export function listSuspensionEvents(
  db: MarketDatabase,
  options: { openOnly?: boolean } = {}
): SuspensionEventRow[] {
  const where = options.openOnly ? 'WHERE actual_resume_date IS NULL' : '';
  const rows = queryMarketRows(
    `SELECT stock_code, suspend_date, expected_resume_date, actual_resume_date,
            reason, source, source_updated_at, fetched_at, updated_at
     FROM suspension_events ${where}
     ORDER BY stock_code, suspend_date`,
    [],
    db
  );
  return rows.map(row => ({
    stockCode: String(row[0]),
    suspendDate: String(row[1]),
    expectedResumeDate: row[2] === null ? null : String(row[2]),
    actualResumeDate: row[3] === null ? null : String(row[3]),
    reason: row[4] === null ? null : String(row[4]),
    source: String(row[5]),
    sourceUpdatedAt: row[6] === null ? null : Number(row[6]),
    fetchedAt: Number(row[7]),
    updatedAt: Number(row[8]),
  }));
}

/** 读取仍未关闭的停牌事件 */
export function listOpenSuspensionEvents(db: MarketDatabase): SuspensionEventRow[] {
  return listSuspensionEvents(db, { openOnly: true });
}

/**
 * 关闭一条停牌事件；只在当前未关闭或新日期更早时更新，避免覆盖更早的确认。
 */
export function closeSuspensionEvent(
  db: MarketDatabase,
  stockCode: string,
  suspendDate: string,
  actualResumeDate: string,
  now: number = Math.floor(Date.now() / 1000)
): number {
  if (!isIsoDate(suspendDate) || !isIsoDate(actualResumeDate)) {
    throw new Error('停牌事件关闭日期非法');
  }
  if (actualResumeDate < suspendDate) {
    throw new Error('停牌事件复牌日早于起始日');
  }
  return executeMarket(
    `UPDATE suspension_events
     SET actual_resume_date = ?, updated_at = ?
     WHERE stock_code = ? AND suspend_date = ?
       AND (actual_resume_date IS NULL OR actual_resume_date > ?)`,
    [actualResumeDate, now, stockCode, suspendDate, actualResumeDate],
    db
  );
}

/**
 * 日线成功写入后，把每段停牌之后的首根有效日线作为其复牌日。
 *
 * 不能只看整批 bar 的第一根：全量回填会从上市日开始，第一根 bar 通常早于停牌；
 * 必须为每个未关闭事件找第一根不早于 suspend_date 的 bar。
 */
export function closeSuspensionEventsForBars(
  db: MarketDatabase,
  stockCode: string,
  barDates: readonly string[],
  now: number = Math.floor(Date.now() / 1000)
): number {
  const dates = Array.from(new Set(barDates.filter(isIsoDate))).sort();
  if (dates.length === 0) {
    return 0;
  }

  let modified = 0;
  transactionMarket(() => {
    const open = listOpenSuspensionEvents(db).filter(event => event.stockCode === stockCode);
    for (const event of open) {
      const resumeDate = dates.find(date => date >= event.suspendDate);
      if (!resumeDate) {
        continue;
      }
      modified += executeMarket(
        `UPDATE suspension_events
         SET actual_resume_date = ?, updated_at = ?
         WHERE stock_code = ? AND suspend_date = ?
           AND (actual_resume_date IS NULL OR actual_resume_date > ?)`,
        [resumeDate, now, stockCode, event.suspendDate, resumeDate],
        db
      );
    }
  }, db);
  return modified;
}

/** 读取停复牌刷新元数据 */
export function getSuspensionMeta(db: MarketDatabase): MarketSuspensionMeta {
  const syncedThrough = getMarketMeta(SUSPENSION_META_SYNCED_THROUGH, db);
  const syncedAtRaw = getMarketMeta(SUSPENSION_META_SYNCED_AT, db);
  const syncedAt = syncedAtRaw === null ? null : Number(syncedAtRaw);
  return {
    syncedThrough: syncedThrough === null || syncedThrough === '' ? null : syncedThrough,
    syncedAt: syncedAt !== null && Number.isFinite(syncedAt) ? syncedAt : null,
    lastError: getMarketMeta(SUSPENSION_META_LAST_ERROR, db),
  };
}

/** 写入停复牌刷新元数据；null 表示删除该键 */
export function setSuspensionMeta(
  db: MarketDatabase,
  entries: {
    syncedThrough?: string | null;
    syncedAt?: number | null;
    lastError?: string | null;
  }
): void {
  const meta: Record<string, string | number | null> = {};
  if (entries.syncedThrough !== undefined) {
    meta[SUSPENSION_META_SYNCED_THROUGH] = entries.syncedThrough;
  }
  if (entries.syncedAt !== undefined) {
    meta[SUSPENSION_META_SYNCED_AT] = entries.syncedAt;
  }
  if (entries.lastError !== undefined) {
    meta[SUSPENSION_META_LAST_ERROR] = entries.lastError;
  }
  setMarketMeta(meta, db);
}

/** sync_state 的轻量修订号，用于汇总缓存失效 */
export function getSyncStateRevision(db: MarketDatabase): number {
  return Number(
    queryMarketValue<number>('SELECT COALESCE(MAX(updated_at), 0) FROM sync_state', [], db) ?? 0
  );
}

/** suspension_events 的轻量修订号，用于汇总缓存失效 */
export function getSuspensionEventsRevision(db: MarketDatabase): number {
  return Number(
    queryMarketValue<number>(
      'SELECT COALESCE(MAX(updated_at), 0) FROM suspension_events',
      [],
      db
    ) ?? 0
  );
}

/**
 * 原始日线写入行：在基础 OHLCV 之外携带数据源口径的涨跌/振幅字段
 */
export interface MarketDailyRawInput extends MarketDailyBar {
  amplitude?: number | null;
  changePercent?: number | null;
  changeAmount?: number | null;
}

/** 原始日线读取行 */
export interface MarketDailyRawRow extends MarketDailyBar {
  amplitude: number | null;
  changePercent: number | null;
  changeAmount: number | null;
}

/**
 * 原始日线批量 UPSERT（幂等，重复下载不新增行）
 * @returns 写入行数
 */
export function upsertDailyRaw(
  db: MarketDatabase,
  stockCode: string,
  bars: readonly MarketDailyRawInput[],
  source: string,
  now: number = Math.floor(Date.now() / 1000)
): number {
  if (bars.length === 0) {
    return 0;
  }
  transactionMarket(() => {
    for (const bar of bars) {
      executeMarket(
        `INSERT INTO kline_daily_raw
           (stock_code, trade_date, open, high, low, close, volume, amount,
            amplitude, change_percent, change_amount, turnover_rate, source, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(stock_code, trade_date) DO UPDATE SET
           open = excluded.open,
           high = excluded.high,
           low = excluded.low,
           close = excluded.close,
           volume = excluded.volume,
           amount = excluded.amount,
           amplitude = excluded.amplitude,
           change_percent = excluded.change_percent,
           change_amount = excluded.change_amount,
           turnover_rate = excluded.turnover_rate,
           source = excluded.source,
           fetched_at = excluded.fetched_at`,
        [
          stockCode,
          bar.tradeDate,
          bar.open,
          bar.high,
          bar.low,
          bar.close,
          bar.volume,
          bar.amount,
          bar.amplitude ?? null,
          bar.changePercent ?? null,
          bar.changeAmount ?? null,
          bar.turnoverRate,
          source,
          now,
        ],
        db
      );
    }
  }, db);
  return bars.length;
}

/**
 * 读取原始日线区间（升序）
 */
export function readDailyRaw(
  db: MarketDatabase,
  stockCode: string,
  startDate?: string,
  endDate?: string
): MarketDailyRawRow[] {
  let sql =
    `SELECT trade_date, open, high, low, close, volume, amount, turnover_rate,
            amplitude, change_percent, change_amount
     FROM kline_daily_raw WHERE stock_code = ?`;
  const params: unknown[] = [stockCode];
  if (startDate) {
    sql += ' AND trade_date >= ?';
    params.push(startDate);
  }
  if (endDate) {
    sql += ' AND trade_date <= ?';
    params.push(endDate);
  }
  sql += ' ORDER BY trade_date ASC';

  return queryMarketRows(sql, params, db).map(row => ({
    tradeDate: String(row[0]),
    open: toNumber(row[1]),
    high: toNumber(row[2]),
    low: toNumber(row[3]),
    close: toNumber(row[4]),
    volume: toNumber(row[5]),
    amount: toNumber(row[6]),
    turnoverRate: toNumber(row[7]),
    amplitude: toNumber(row[8]),
    changePercent: toNumber(row[9]),
    changeAmount: toNumber(row[10]),
  }));
}

/**
 * 日 K 回退所需的单股最新一根原始日线
 *
 * `kline_daily_raw` 只存不复权事实行，因此不存在复权口径选择，直接使用存储值。
 */
export interface KlineFallbackQuote {
  /** 交易日，YYYY-MM-DD */
  tradeDate: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  changeAmount: number | null;
  changePercent: number | null;
}

/**
 * 批量取给定代码集合中每只股票各自最新一根原始日线，用于实时行情缺失时回退。
 *
 * 单条 SQL 完成：先按股票分组取 `MAX(trade_date)`，再联接回 `kline_daily_raw` 取整行。
 * 每行的 `trade_date` 即该股自身的最新交易日，新鲜度由调用方逐股判定。
 *
 * @param stockCodes 股票代码列表（纯数字）
 * @returns 股票代码 → 最新日线；库中无记录的股票不在 Map 中
 */
export function readLatestRawQuotes(
  db: MarketDatabase,
  stockCodes: readonly string[]
): Map<string, KlineFallbackQuote> {
  const quotes = new Map<string, KlineFallbackQuote>();
  const codes = Array.from(new Set(stockCodes.filter(code => typeof code === 'string' && code !== '')));
  if (codes.length === 0) {
    return quotes;
  }

  const placeholders = codes.map(() => '?').join(', ');
  const rows = queryMarketRows(
    `SELECT r.stock_code, r.trade_date, r.open, r.close, r.high, r.low,
            r.change_amount, r.change_percent
     FROM kline_daily_raw r
     INNER JOIN (
       SELECT stock_code, MAX(trade_date) AS latest
       FROM kline_daily_raw
       WHERE stock_code IN (${placeholders})
       GROUP BY stock_code
     ) m ON m.stock_code = r.stock_code AND m.latest = r.trade_date`,
    codes,
    db
  );

  for (const row of rows) {
    const stockCode = String(row[0] ?? '');
    if (stockCode === '') {
      continue;
    }
    quotes.set(stockCode, {
      tradeDate: String(row[1] ?? ''),
      open: toNumber(row[2]),
      close: toNumber(row[3]),
      high: toNumber(row[4]),
      low: toNumber(row[5]),
      changeAmount: toNumber(row[6]),
      changePercent: toNumber(row[7]),
    });
  }

  return quotes;
}

/**
 * 取某股票不晚于指定日期的最近一条不复权收盘价
 *
 * @param stockCode 股票代码（纯数字）
 * @param date 截止日期 YYYY-MM-DD
 * @param inclusive 是否包含 `date` 当天（`false` 时严格早于该日，用于期初快照）
 * @returns 收盘价；无记录或收盘价为 null 时返回 null
 */
export function readRawCloseOnOrBefore(
  db: MarketDatabase,
  stockCode: string,
  date: string,
  inclusive = true
): number | null {
  const value = queryMarketValue<number>(
    `SELECT close FROM kline_daily_raw
     WHERE stock_code = ? AND trade_date ${inclusive ? '<=' : '<'} ?
     ORDER BY trade_date DESC LIMIT 1`,
    [stockCode, date],
    db
  );
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 取某股票最新一条非空不复权收盘价
 *
 * @param stockCode 股票代码（纯数字）
 * @returns 收盘价；无记录时返回 null
 */
export function readLatestRawClose(db: MarketDatabase, stockCode: string): number | null {
  const value = queryMarketValue<number>(
    `SELECT close FROM kline_daily_raw
     WHERE stock_code = ? AND close IS NOT NULL
     ORDER BY trade_date DESC LIMIT 1`,
    [stockCode],
    db
  );
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 读取某股票原始日线的最早/最晚交易日 */
export function getRawDateRange(
  db: MarketDatabase,
  stockCode: string
): { earliest: string | null; latest: string | null } {
  const rows = queryMarketRows(
    'SELECT MIN(trade_date), MAX(trade_date) FROM kline_daily_raw WHERE stock_code = ?',
    [stockCode],
    db
  );
  if (rows.length === 0) {
    return { earliest: null, latest: null };
  }
  return {
    earliest: rows[0][0] === null ? null : String(rows[0][0]),
    latest: rows[0][1] === null ? null : String(rows[0][1]),
  };
}

/**
 * 读取某股票早于指定日期的最后一根原始日线日期
 *
 * 区间更新用它作请求锚点：锚点必须是该证券自己确实有数据的日子，
 * 停牌/复牌股不能用市场日历的前一交易日代替。
 */
export function readLastRawDateBefore(
  db: MarketDatabase,
  stockCode: string,
  date: string
): string | null {
  const value = queryMarketValue<string>(
    'SELECT MAX(trade_date) FROM kline_daily_raw WHERE stock_code = ? AND trade_date < ?',
    [stockCode, date],
    db
  );
  return typeof value === 'string' && value !== '' ? value : null;
}

/** 批量读取各股票早于指定日期的最后一根原始日线日期（按 500 只分块，避免 SQL 变量数超限） */
export function readLastRawDatesBefore(
  db: MarketDatabase,
  stockCodes: readonly string[],
  date: string
): Map<string, string> {
  const result = new Map<string, string>();
  const codes = Array.from(new Set(stockCodes.filter(code => code !== '')));
  const chunkSize = 500;
  for (let index = 0; index < codes.length; index += chunkSize) {
    const chunk = codes.slice(index, index + chunkSize);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = queryMarketRows(
      `SELECT stock_code, MAX(trade_date) FROM kline_daily_raw
       WHERE trade_date < ? AND stock_code IN (${placeholders})
       GROUP BY stock_code`,
      [date, ...chunk],
      db
    );
    for (const row of rows) {
      const code = String(row[0] ?? '');
      const value = row[1] === null || row[1] === undefined ? '' : String(row[1]);
      if (code !== '' && value !== '') {
        result.set(code, value);
      }
    }
  }
  return result;
}

/** 因子写入行 */
export interface MarketFactorRow {
  tradeDate: string;
  qfqFactor: number;
  hfqFactor: number;
}

/**
 * 按股票全量替换复权因子：同一事务内删除旧因子并写入新因子
 */
export function replaceAdjustFactors(
  db: MarketDatabase,
  stockCode: string,
  rows: readonly MarketFactorRow[],
  source: string = FACTOR_SOURCE,
  now: number = Math.floor(Date.now() / 1000)
): number {
  transactionMarket(() => {
    executeMarket('DELETE FROM adjust_factors WHERE stock_code = ?', [stockCode], db);
    insertFactors(db, stockCode, rows, source, now);
  }, db);
  return rows.length;
}

/**
 * 局部写入因子（增量场景：只有新区间的原始与复权价，无法重建全历史因子）
 */
export function upsertAdjustFactors(
  db: MarketDatabase,
  stockCode: string,
  rows: readonly MarketFactorRow[],
  source: string = FACTOR_SOURCE,
  now: number = Math.floor(Date.now() / 1000)
): number {
  if (rows.length === 0) {
    return 0;
  }
  transactionMarket(() => {
    insertFactors(db, stockCode, rows, source, now);
  }, db);
  return rows.length;
}

function insertFactors(
  db: MarketDatabase,
  stockCode: string,
  rows: readonly MarketFactorRow[],
  source: string,
  now: number
): void {
  for (const row of rows) {
    executeMarket(
      `INSERT INTO adjust_factors (stock_code, trade_date, qfq_factor, hfq_factor, source, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(stock_code, trade_date) DO UPDATE SET
         qfq_factor = excluded.qfq_factor,
         hfq_factor = excluded.hfq_factor,
         source = excluded.source,
         fetched_at = excluded.fetched_at`,
      [stockCode, row.tradeDate, row.qfqFactor, row.hfqFactor, source, now],
      db
    );
  }
}

/** 因子数量 */
export function countAdjustFactors(db: MarketDatabase, stockCode: string): number {
  return Number(
    queryMarketValue<number>('SELECT COUNT(*) FROM adjust_factors WHERE stock_code = ?', [stockCode], db) ?? 0
  );
}

/** 读取某股票某复权类型的最近一个因子值（无记录返回 null） */
export function readLatestAdjustFactor(
  db: MarketDatabase,
  stockCode: string,
  adjust: 'qfq' | 'hfq'
): number | null {
  const column = adjust === 'qfq' ? 'qfq_factor' : 'hfq_factor';
  const value = queryMarketValue<number | null>(
    `SELECT ${column} FROM adjust_factors WHERE stock_code = ? ORDER BY trade_date DESC LIMIT 1`,
    [stockCode],
    db
  );
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 读取某股票某复权类型的逐日因子
 * @param adjust 'qfq' | 'hfq'
 */
export function readAdjustFactors(
  db: MarketDatabase,
  stockCode: string,
  adjust: 'qfq' | 'hfq'
): Map<string, number> {
  const column = adjust === 'qfq' ? 'qfq_factor' : 'hfq_factor';
  const rows = queryMarketRows(
    `SELECT trade_date, ${column} FROM adjust_factors WHERE stock_code = ? ORDER BY trade_date`,
    [stockCode],
    db
  );
  const factors = new Map<string, number>();
  for (const row of rows) {
    const value = toNumber(row[1]);
    if (value !== null) {
      factors.set(String(row[0]), value);
    }
  }
  return factors;
}

/** 读取某股票某复权类型不晚于指定日期的最近一个因子值 */
export function readAdjustFactorOnOrBefore(
  db: MarketDatabase,
  stockCode: string,
  adjust: 'qfq' | 'hfq',
  date: string
): number | null {
  const column = adjust === 'qfq' ? 'qfq_factor' : 'hfq_factor';
  const value = queryMarketValue<number | null>(
    `SELECT ${column} FROM adjust_factors
     WHERE stock_code = ? AND trade_date <= ?
     ORDER BY trade_date DESC LIMIT 1`,
    [stockCode, date],
    db
  );
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 是否存在晚于指定日期的原始日线（区间更新判定是否为尾部） */
export function hasRawBarAfter(db: MarketDatabase, stockCode: string, date: string): boolean {
  const value = queryMarketValue<number>(
    'SELECT 1 FROM kline_daily_raw WHERE stock_code = ? AND trade_date > ? LIMIT 1',
    [stockCode, date],
    db
  );
  return value !== null;
}

/** 读取某股票指定区间的因子行（增量写入前的一致性校验） */
export function readAdjustFactorsInRange(
  db: MarketDatabase,
  stockCode: string,
  startDate: string,
  endDate: string
): MarketFactorRow[] {
  const rows = queryMarketRows(
    `SELECT trade_date, qfq_factor, hfq_factor FROM adjust_factors
     WHERE stock_code = ? AND trade_date >= ? AND trade_date <= ?
     ORDER BY trade_date ASC`,
    [stockCode, startDate, endDate],
    db
  );
  return rows.map(row => ({
    tradeDate: String(row[0]),
    qfqFactor: Number(row[1]),
    hfqFactor: Number(row[2]),
  }));
}

/**
 * 重建派生周/月线
 * @param db 行情库
 * @param stockCode 股票代码
 * @param period 周期类型
 * @param options.fromDate 增量起点（包含）；缺省表示整只股票全量重建
 * @param options.calendar 升序交易日（用于 is_final）
 * @returns 写入的周期行数
 */
export function rebuildDerivedPeriods(
  db: MarketDatabase,
  stockCode: string,
  period: MarketPeriod,
  options: { fromDate?: string; calendar?: readonly string[]; source?: string; now?: number } = {}
): MarketDerivedBar[] {
  const table = DERIVED_TABLES[period];
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const source = options.source ?? DERIVED_SOURCE;
  const fromPeriodStart = options.fromDate ? periodStartOf(options.fromDate, period) : null;
  const bars = readDailyRaw(db, stockCode, fromPeriodStart ?? undefined);
  const derived = aggregateBars(bars, period, options.calendar ?? []);

  transactionMarket(() => {
    if (fromPeriodStart) {
      // 按 period_start_date 删除受影响周期：禁止用 period_end_date 作为周期身份
      executeMarket(
        `DELETE FROM ${table} WHERE stock_code = ? AND period_start_date >= ?`,
        [stockCode, fromPeriodStart],
        db
      );
    } else {
      executeMarket(`DELETE FROM ${table} WHERE stock_code = ?`, [stockCode], db);
    }

    for (const bar of derived) {
      executeMarket(
        `INSERT INTO ${table}
           (stock_code, period_start_date, period_end_date, is_final, open, high, low, close,
            volume, amount, turnover_rate, source, generated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          stockCode,
          bar.periodStartDate,
          bar.periodEndDate,
          bar.isFinal ? 1 : 0,
          bar.open,
          bar.high,
          bar.low,
          bar.close,
          bar.volume,
          bar.amount,
          bar.turnoverRate,
          source,
          now,
        ],
        db
      );
    }
  }, db);

  return derived;
}

/** 读取不复权派生周期 */
export function readDerivedPeriods(
  db: MarketDatabase,
  stockCode: string,
  period: MarketPeriod
): MarketDerivedBar[] {
  const table = DERIVED_TABLES[period];
  const rows = queryMarketRows(
    `SELECT period_start_date, period_end_date, is_final, open, high, low, close, volume, amount, turnover_rate
     FROM ${table} WHERE stock_code = ? ORDER BY period_start_date ASC`,
    [stockCode],
    db
  );
  return rows.map(row => ({
    periodStartDate: String(row[0]),
    periodEndDate: String(row[1]),
    isFinal: Number(row[2]) === 1,
    open: toNumber(row[3]),
    high: toNumber(row[4]),
    low: toNumber(row[5]),
    close: toNumber(row[6]),
    volume: toNumber(row[7]),
    amount: toNumber(row[8]),
    turnoverRate: toNumber(row[9]),
  }));
}

/**
 * 读取复权周/月线：先对日线逐日应用因子，再按周/月聚合
 *
 * 因子完全缺失时返回空数组（复权周期数据不可用），不得退化为不复权数据。
 * 个别日期缺因子时跳过该日，避免用错误因子污染整段聚合。
 */
export function readAdjustedPeriodKline(
  db: MarketDatabase,
  stockCode: string,
  period: MarketPeriod,
  adjust: 'qfq' | 'hfq',
  calendar: readonly string[] = []
): MarketAdjustedPeriodBar[] {
  const factors = readAdjustFactors(db, stockCode, adjust);
  if (factors.size === 0) {
    return [];
  }
  const bars = readDailyRaw(db, stockCode);
  const withFactor = bars
    .filter(bar => factors.has(bar.tradeDate))
    .map(bar => ({ ...bar, factor: factors.get(bar.tradeDate) as number }));
  if (withFactor.length === 0) {
    return [];
  }
  return aggregateAdjustedBars(withFactor, period, calendar);
}

/** 带涨跌字段的 K 线来源行（日线原始行与复权周期行均满足） */
interface KlineBarWithChanges {
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
  amount: number | null;
  turnoverRate: number | null;
  amplitude: number | null;
  changePercent: number | null;
  changeAmount: number | null;
}

/** 补齐涨跌字段后的派生周期行，保留周期身份用于展示日期映射 */
interface DerivedKlineBar extends KlineBarWithChanges {
  periodEndDate: string;
}

/** 按相邻收盘价补齐派生周期未存储的涨跌字段；首根返回 null */
function withDerivedChanges(bars: readonly MarketDerivedBar[]): DerivedKlineBar[] {
  return bars.map((bar, index) => {
    const previousClose = index > 0 ? bars[index - 1].close : null;
    const hasPrevious = typeof previousClose === 'number' && previousClose > 0;
    const hasClose = typeof bar.close === 'number';
    const changeAmount = hasPrevious && hasClose ? (bar.close as number) - (previousClose as number) : null;
    const changePercent = changeAmount === null ? null : (changeAmount / (previousClose as number)) * 100;
    const amplitude =
      hasPrevious && typeof bar.high === 'number' && typeof bar.low === 'number'
        ? ((bar.high - bar.low) / (previousClose as number)) * 100
        : null;
    return { ...bar, changeAmount, changePercent, amplitude };
  });
}

/**
 * 读取复权日线：逐日应用因子到开高低收，并在主进程按复权价计算涨跌字段。
 * 因子完全缺失时返回空数组，不退化为不复权数据。
 */
export function readAdjustedDaily(
  db: MarketDatabase,
  stockCode: string,
  adjust: Exclude<MarketKlineAdjust, 'none'>
): MarketDailyRawRow[] {
  const factors = readAdjustFactors(db, stockCode, adjust);
  if (factors.size === 0) {
    return [];
  }

  const scaled: MarketDailyRawRow[] = [];
  for (const bar of readDailyRaw(db, stockCode)) {
    const factor = factors.get(bar.tradeDate);
    if (factor === undefined || !Number.isFinite(factor) || factor <= 0) {
      continue;
    }
    scaled.push({
      ...bar,
      open: bar.open === null ? null : bar.open * factor,
      high: bar.high === null ? null : bar.high * factor,
      low: bar.low === null ? null : bar.low * factor,
      close: bar.close === null ? null : bar.close * factor,
      changeAmount: null,
      changePercent: null,
      amplitude: null,
    });
  }

  return scaled.map((bar, index) => {
    const previousClose = index > 0 ? scaled[index - 1].close : null;
    const hasPrevious = typeof previousClose === 'number' && previousClose > 0;
    const hasClose = typeof bar.close === 'number';
    const changeAmount = hasPrevious && hasClose ? (bar.close as number) - (previousClose as number) : null;
    const changePercent = changeAmount === null ? null : (changeAmount / (previousClose as number)) * 100;
    const amplitude =
      hasPrevious && typeof bar.high === 'number' && typeof bar.low === 'number'
        ? ((bar.high - bar.low) / (previousClose as number)) * 100
        : null;
    return { ...bar, changeAmount, changePercent, amplitude };
  });
}

function toMarketKlineBar(tradeDate: string, bar: KlineBarWithChanges): MarketKlineBar {
  return {
    tradeDate,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    amount: bar.amount,
    turnoverRate: bar.turnoverRate,
    amplitude: bar.amplitude,
    changePercent: bar.changePercent,
    changeAmount: bar.changeAmount,
  };
}

/** 按周期与复权类型读取全市场 K 线，统一返回完整升序历史 */
export function readMarketKline(db: MarketDatabase, query: MarketKlineQuery): MarketKlineBar[] {
  const { stockCode, period, adjust } = query;

  if (period === 'd') {
    const bars = adjust === 'none' ? readDailyRaw(db, stockCode) : readAdjustedDaily(db, stockCode, adjust);
    return bars.map(bar => toMarketKlineBar(bar.tradeDate, bar));
  }

  const marketPeriod: MarketPeriod = period === 'w' ? 'weekly' : 'monthly';
  if (adjust !== 'none') {
    return readAdjustedPeriodKline(db, stockCode, marketPeriod, adjust).map(bar =>
      toMarketKlineBar(bar.periodEndDate, bar)
    );
  }

  return withDerivedChanges(readDerivedPeriods(db, stockCode, marketPeriod)).map(bar =>
    toMarketKlineBar(bar.periodEndDate, bar)
  );
}

/**
 * 写入质量异常记录（不阻断导入）
 *
 * 按 `(stock_code, trade_date, issue_type)` 幂等：同一缺口重复检测时覆盖旧行，
 * 避免任务重跑堆积重复记录。
 */
export function insertQualityIssues(
  db: MarketDatabase,
  issues: readonly MarketQualityIssue[],
  now: number = Math.floor(Date.now() / 1000)
): number {
  if (issues.length === 0) {
    return 0;
  }
  transactionMarket(() => {
    for (const issue of issues) {
      // trade_date 可能为 NULL，用 IS 而非 = 才能命中空值行
      executeMarket(
        `DELETE FROM data_quality_issues
         WHERE stock_code = ? AND trade_date IS ? AND issue_type = ?`,
        [issue.stockCode, issue.tradeDate, issue.issueType],
        db
      );
      executeMarket(
        `INSERT INTO data_quality_issues (stock_code, trade_date, issue_type, detail, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [issue.stockCode, issue.tradeDate, issue.issueType, issue.detail, now],
        db
      );
    }
  }, db);
  return issues.length;
}

/** 质量异常数量（测试与状态展示用） */
export function countQualityIssues(db: MarketDatabase, issueType?: string): number {
  return Number(
    queryMarketValue<number>(
      issueType
        ? 'SELECT COUNT(*) FROM data_quality_issues WHERE issue_type = ?'
        : 'SELECT COUNT(*) FROM data_quality_issues',
      issueType ? [issueType] : [],
      db
    ) ?? 0
  );
}

/**
 * 幂等生成待执行任务：已存在的 task_key 不重复插入
 * @returns 新插入的任务数
 */
export function insertPendingTasks(
  db: MarketDatabase,
  tasks: ReadonlyArray<{ stockCode: string | null; dataKind: MarketDataKind }>,
  now: number = Math.floor(Date.now() / 1000)
): number {
  let inserted = 0;
  transactionMarket(() => {
    for (const task of tasks) {
      const taskKey = buildTaskKey(task.stockCode, task.dataKind);
      // ON CONFLICT DO NOTHING：changes() = 1 表示本次真正插入
      const modified = executeMarket(
        `INSERT INTO sync_state (task_key, stock_code, data_kind, status, retry_count, updated_at)
         VALUES (?, ?, ?, 'pending', 0, ?)
         ON CONFLICT(task_key) DO NOTHING`,
        [taskKey, task.stockCode, task.dataKind, now],
        db
      );
      inserted += modified;
    }
  }, db);
  return inserted;
}

/** 读取任务 */
export function getTask(db: MarketDatabase, taskKey: string): MarketTaskRow | null {
  const rows = queryMarketRows(
    `SELECT task_key, stock_code, data_kind, last_success_date, status, retry_count, next_retry_at, last_error
     FROM sync_state WHERE task_key = ?`,
    [taskKey],
    db
  );
  return rows.length > 0 ? toTaskRow(rows[0]) : null;
}

/**
 * 领取一个可执行任务并置为 running
 *
 * 可执行：`pending`，或 `failed` 且 `next_retry_at` 已到期（未达到最大重试次数）
 * 排序：市场级任务优先（证券池/日历是日线任务的前提），其余按插入顺序
 */
export function claimNextTask(db: MarketDatabase, now: number = Date.now()): MarketTaskRow | null {
  const rows = queryMarketRows(
    `SELECT task_key, stock_code, data_kind, last_success_date, status, retry_count, next_retry_at, last_error
     FROM sync_state
     WHERE status = 'pending'
        OR (status = 'failed' AND next_retry_at IS NOT NULL AND next_retry_at <= ?)
     ORDER BY
       CASE data_kind
         WHEN 'active_codes' THEN 0
         WHEN 'delisted_codes' THEN 1
         WHEN 'calendar' THEN 2
         ELSE 3
       END,
       rowid ASC
     LIMIT 1`,
    [now],
    db
  );
  if (rows.length === 0) {
    return null;
  }
  const task = toTaskRow(rows[0]);
  const nowSec = Math.floor(now / 1000);
  executeMarket(
    `UPDATE sync_state SET status = 'running', last_attempt_at = ?, updated_at = ?
     WHERE task_key = ?`,
    [nowSec, nowSec, task.taskKey],
    db
  );
  return { ...task, status: 'running' };
}

/** 标记任务成功 */
export function markTaskSuccess(
  db: MarketDatabase,
  taskKey: string,
  lastSuccessDate: string | null,
  now: number = Math.floor(Date.now() / 1000)
): void {
  executeMarket(
    `UPDATE sync_state
     SET status = 'success', last_success_date = COALESCE(?, last_success_date),
         retry_count = 0, next_retry_at = NULL, last_error = NULL, updated_at = ?
     WHERE task_key = ?`,
    [lastSuccessDate, now, taskKey],
    db
  );
}

/** 标记任务失败并安排下一次自动重试（已达到上限时不再排期） */
export function markTaskRetry(
  db: MarketDatabase,
  taskKey: string,
  options: { retryCount: number; nextRetryAt: number | null; error: string },
  now: number = Math.floor(Date.now() / 1000)
): void {
  executeMarket(
    `UPDATE sync_state
     SET status = 'failed', retry_count = ?, next_retry_at = ?, last_error = ?, updated_at = ?
     WHERE task_key = ?`,
    [
      options.retryCount,
      options.nextRetryAt === null ? null : Math.floor(options.nextRetryAt / 1000),
      options.error,
      now,
      taskKey,
    ],
    db
  );
}

/**
 * 进程重启恢复：running 任务回退 pending，控制状态置 idle
 * @returns 回退的任务数
 */
export function resetInterruptedTasks(
  db: MarketDatabase,
  now: number = Math.floor(Date.now() / 1000)
): number {
  const modified = executeMarket(
    `UPDATE sync_state SET status = 'pending', updated_at = ? WHERE status = 'running'`,
    [now],
    db
  );
  setMarketMeta({ sync_control_state: 'idle' }, db);
  return modified;
}

/**
 * 重试失败任务：只重置 failed 任务，success 任务与已完成数据保持不变
 * @returns 被重置的任务数
 */
export function resetFailedTasks(
  db: MarketDatabase,
  now: number = Date.now()
): number {
  const nowSec = Math.floor(now / 1000);
  return executeMarket(
    `UPDATE sync_state
     SET status = 'pending', retry_count = 0, next_retry_at = ?, last_error = NULL, updated_at = ?
     WHERE status = 'failed'`,
    [nowSec, nowSec],
    db
  );
}

/** 把指定股票的任务重置为 pending（增量更新/因子补算用，不新建任务键） */
export function resetTasksForStocks(
  db: MarketDatabase,
  stockCodes: readonly string[],
  now: number = Math.floor(Date.now() / 1000)
): number {
  let modified = 0;
  transactionMarket(() => {
    for (const stockCode of stockCodes) {
      for (const kind of ['raw_daily'] as const) {
        modified += executeMarket(
          `UPDATE sync_state
           SET status = 'pending', retry_count = 0, next_retry_at = NULL, last_error = NULL, updated_at = ?
           WHERE task_key = ?`,
          [now, buildTaskKey(stockCode, kind)],
          db
        );
      }
    }
  }, db);
  return modified;
}

/** 把指定任务重置为 pending（增量补跑用，不新建任务键） */
export function setTasksPending(
  db: MarketDatabase,
  taskKeys: readonly string[],
  now: number = Math.floor(Date.now() / 1000)
): number {
  let modified = 0;
  transactionMarket(() => {
    for (const taskKey of taskKeys) {
      modified += executeMarket(
        `UPDATE sync_state
         SET status = 'pending', retry_count = 0, next_retry_at = NULL, last_error = NULL, updated_at = ?
         WHERE task_key = ?`,
        [now, taskKey],
        db
      );
    }
  }, db);
  return modified;
}

/**
 * 清理不再属于真实缺口、但仍停留在 pending 的日线任务。
 *
 * 只清理已有断点（`last_success_date` 非空）的任务；新建证券的全量回填任务
 * 尚无断点，即使不在真实缺口集合里也必须保持 pending 供调度器下载。
 * 只把状态改为 success，保留 `last_success_date`，不删除任务行；
 * 停牌覆盖任务因此不会推进断点，复牌后仍可重新分类为真实缺口。
 * @param keepTaskKeys 仍需保持 pending 的真实缺口任务键
 * @returns 清理的任务数
 */
export function markPendingDailyTasksSuccessExcept(
  db: MarketDatabase,
  keepTaskKeys: readonly string[],
  now: number = Math.floor(Date.now() / 1000)
): number {
  const keep = new Set(keepTaskKeys);
  const staleTaskKeys = listDailyTasks(db)
    .filter(task => task.status === 'pending' && task.lastSuccessDate !== null)
    .map(task => buildTaskKey(task.stockCode, task.dataKind))
    .filter(taskKey => !keep.has(taskKey));

  if (staleTaskKeys.length === 0) {
    return 0;
  }

  let modified = 0;
  transactionMarket(() => {
    for (const taskKey of staleTaskKeys) {
      modified += executeMarket(
        `UPDATE sync_state
         SET status = 'success', retry_count = 0, next_retry_at = NULL, last_error = NULL, updated_at = ?
         WHERE task_key = ? AND status = 'pending'`,
        [now, taskKey],
        db
      );
    }
  }, db);
  return modified;
}

/**
 * 把停牌数据刷新后确认属于停牌覆盖的 pending 日线任务恢复为 success。
 *
 * 只回退已有断点的任务，只修改 status 与 updated_at：
 * - 不推进 last_success_date，复牌后仍可重新分类为真实缺口
 * - 不清理重试信息，不影响其它 pending 任务
 */
export function revertSuspensionCoveredPendingTasks(
  db: MarketDatabase,
  coveredTaskKeys: readonly string[],
  now: number = Math.floor(Date.now() / 1000)
): number {
  const covered = new Set(coveredTaskKeys);
  const taskKeys = listDailyTasks(db)
    .filter(task => task.status === 'pending' && task.lastSuccessDate !== null)
    .map(task => (task.stockCode === null ? null : buildTaskKey(task.stockCode, task.dataKind)))
    .filter((taskKey): taskKey is string => taskKey !== null && covered.has(taskKey));

  if (taskKeys.length === 0) {
    return 0;
  }

  let modified = 0;
  transactionMarket(() => {
    for (const taskKey of taskKeys) {
      modified += executeMarket(
        `UPDATE sync_state
         SET status = 'success', updated_at = ?
         WHERE task_key = ? AND status = 'pending'`,
        [now, taskKey],
        db
      );
    }
  }, db);
  return modified;
}

/** 增量补跑汇总（只统计在市证券的日线任务） */
export interface MarketIncrementalSummary {
  /** 在市证券的日线任务总数（应为 在市政券数 × 1） */
  activeTaskCount: number;
  /** 尚无 last_success_date 的任务数（>0 表示全量回填未完成） */
  missingLastSuccess: number;
  /** 真实待补任务数（不含停牌覆盖任务） */
  behindCount: number;
  /**
   * 真实待补任务中最小的有效缺失首日（跳过已确认停牌覆盖的交易日）。
   * 用于页面“真实最早缺失日期”，不是断点起点。
   */
  earliestGapStart: string | null;
  /** 因缺失尾部被已确认停牌覆盖而排除的任务数 */
  suspensionCoveredTaskCount: number;
  /** 停牌覆盖任务中最早的缺失首日 */
  suspensionCoveredEarliestDate: string | null;
  /** 真实待补任务键 */
  realGapTaskKeys: string[];
  /** 真实待补任务的缺失首日（断点起点，含停牌日），供批量预取计算写入范围 */
  gapStartByTaskKey: Record<string, string>;
  /** 真实待补任务的 last_success_date，按任务键索引，供批量预取作为请求锚点 */
  anchorByTaskKey: Record<string, string>;
  /** 停牌覆盖任务键 */
  suspensionCoveredTaskKeys: string[];
}

export interface SummarizeIncrementalOptions {
  /** 交易日历（调用方已有缓存时直接传入） */
  calendar?: readonly string[];
  /** 停牌事件（调用方已读取时直接传入） */
  suspensionEvents?: readonly SuspensionEventRow[];
  /** 停复牌数据状态；非 ok 时不排除任何任务 */
  suspensionDataState?: SuspensionDataState;
}

/**
 * 汇总增量补跑所需信息（供 1 秒轮询状态使用）。
 *
 * 数量/缺失断点仍走 SQL；停牌覆盖分类只对日线任务做一次纯函数遍历，
 * 调用方可用 revise + 缓存避免重复计算。
 * @param latestTradeDate 最新交易日（YYYY-MM-DD）
 */
export function summarizeIncrementalTasks(
  db: MarketDatabase,
  latestTradeDate: string,
  options: SummarizeIncrementalOptions = {}
): MarketIncrementalSummary {
  const rows = queryMarketRows(
    `SELECT COUNT(*),
            SUM(CASE WHEN s.last_success_date IS NULL THEN 1 ELSE 0 END)
     FROM sync_state s
     JOIN securities sec ON sec.code = s.stock_code
     WHERE sec.is_active = 1
       AND s.data_kind = 'raw_daily'`,
    [],
    db
  );
  const row = rows[0] ?? [];
  const activeTaskCount = Number(row[0] ?? 0);
  const missingLastSuccess = Number(row[1] ?? 0);

  const calendar = options.calendar ?? listTradingCalendar(db);
  const suspensionEvents = options.suspensionEvents ?? listSuspensionEvents(db);
  const suspensionDataState = options.suspensionDataState ?? 'unavailable';
  const activeCodes = new Set(listSecurities(db, { activeOnly: true }).map(item => item.code));
  const tasks = listDailyTasks(db)
    .filter(task => task.stockCode !== null && activeCodes.has(task.stockCode))
    .map(task => ({
      taskKey: buildTaskKey(task.stockCode, task.dataKind),
      stockCode: task.stockCode,
      dataKind: task.dataKind,
      lastSuccessDate: task.lastSuccessDate,
      status: task.status,
    }));

  const classified: ClassifiedIncrementalTask[] = classifyIncrementalTasks(
    tasks,
    calendar,
    latestTradeDate,
    suspensionEvents.map(event => ({
      stockCode: event.stockCode,
      suspendDate: event.suspendDate,
      actualResumeDate: event.actualResumeDate,
    })),
    suspensionDataState
  );

  const realGapTaskKeys: string[] = [];
  const gapStartByTaskKey: Record<string, string> = {};
  const anchorByTaskKey: Record<string, string> = {};
  const suspensionCoveredTaskKeys: string[] = [];
  let earliestGapStart: string | null = null;
  let suspensionCoveredEarliestDate: string | null = null;

  for (const item of classified) {
    if (!item.firstMissingDate) {
      continue;
    }
    if (item.suspensionCovered) {
      suspensionCoveredTaskKeys.push(item.taskKey);
      if (
        suspensionCoveredEarliestDate === null ||
        item.firstMissingDate < suspensionCoveredEarliestDate
      ) {
        suspensionCoveredEarliestDate = item.firstMissingDate;
      }
      continue;
    }

    realGapTaskKeys.push(item.taskKey);
    gapStartByTaskKey[item.taskKey] = item.firstMissingDate;
    if (item.lastSuccessDate !== null) {
      anchorByTaskKey[item.taskKey] = item.lastSuccessDate;
    }
    if (
      item.effectiveFirstMissingDate !== null &&
      (earliestGapStart === null || item.effectiveFirstMissingDate < earliestGapStart)
    ) {
      earliestGapStart = item.effectiveFirstMissingDate;
    }
  }

  return {
    activeTaskCount,
    missingLastSuccess,
    behindCount: realGapTaskKeys.length,
    earliestGapStart,
    suspensionCoveredTaskCount: suspensionCoveredTaskKeys.length,
    suspensionCoveredEarliestDate,
    realGapTaskKeys,
    gapStartByTaskKey,
    anchorByTaskKey,
    suspensionCoveredTaskKeys,
  };
}

/** 任务状态计数 */
export function countTasks(db: MarketDatabase): MarketTaskCounts {
  // 只统计当前任务口径，避免残留的旧复权任务行放大任务总数
  const rows = queryMarketRows(
    `SELECT status, COUNT(*) FROM sync_state
     WHERE data_kind IN ('active_codes', 'delisted_codes', 'calendar', 'raw_daily')
     GROUP BY status`,
    [],
    db
  );
  const counts: MarketTaskCounts = {
    total: 0,
    pending: 0,
    running: 0,
    success: 0,
    failed: 0,
    disabled: 0,
  };
  for (const row of rows) {
    const status = String(row[0]) as MarketTaskStatus;
    const count = Number(row[1]);
    if (status in counts) {
      counts[status] = count;
    }
    counts.total += count;
  }
  return counts;
}

/** 日线任务数量（按状态过滤可选） */
export function countDailyTasks(db: MarketDatabase, status?: MarketTaskStatus): number {
  const params: unknown[] = [];
  let sql = `SELECT COUNT(*) FROM sync_state WHERE data_kind = 'raw_daily'`;
  if (status) {
    sql += ' AND status = ?';
    params.push(status);
  }
  return Number(queryMarketValue<number>(sql, params, db) ?? 0);
}

/** 存在未完成（pending/running）的日线任务时返回数量 */
export function countUnfinishedDailyTasks(db: MarketDatabase): number {
  return Number(
    queryMarketValue<number>(
      `SELECT COUNT(*) FROM sync_state
       WHERE data_kind = 'raw_daily'
         AND status IN ('pending', 'running')`,
      [],
      db
    ) ?? 0
  );
}

/** 距离下一次到期重试的毫秒数；无排期时返回 null */
export function nextScheduledRetryAt(db: MarketDatabase): number | null {
  const value = queryMarketValue<number>(
    `SELECT MIN(next_retry_at) FROM sync_state
     WHERE status = 'failed' AND next_retry_at IS NOT NULL`,
    [],
    db
  );
  return value === null ? null : Number(value) * 1000;
}

/** 失败任务读取行（页面失败任务表） */
export interface MarketFailedTaskRow {
  taskKey: string;
  stockCode: string | null;
  dataKind: MarketDataKind;
  retryCount: number;
  lastError: string | null;
  nextRetryAt: number | null;
}

/** 读取失败任务（按最近更新时间倒序） */
export function listFailedTasks(db: MarketDatabase, limit = 50): MarketFailedTaskRow[] {
  const rows = queryMarketRows(
    `SELECT task_key, stock_code, data_kind, retry_count, last_error, next_retry_at
     FROM sync_state
     WHERE status = 'failed'
       AND data_kind IN ('active_codes', 'delisted_codes', 'calendar', 'raw_daily')
     ORDER BY updated_at DESC LIMIT ?`,
    [Math.max(1, Math.floor(limit))],
    db
  );
  return rows.map(row => ({
    taskKey: String(row[0]),
    stockCode: row[1] === null ? null : String(row[1]),
    dataKind: String(row[2]) as MarketDataKind,
    retryCount: Number(row[3]),
    lastError: row[4] === null ? null : String(row[4]),
    nextRetryAt: row[5] === null ? null : Number(row[5]) * 1000,
  }));
}

/** 最近一条失败错误 */
export function lastFailedError(db: MarketDatabase): string | null {
  const value = queryMarketValue<string>(
    `SELECT last_error FROM sync_state
     WHERE status = 'failed' AND last_error IS NOT NULL
     ORDER BY updated_at DESC LIMIT 1`,
    [],
    db
  );
  return value === null ? null : String(value);
}

/**
 * 列出「断点停滞」的日线任务
 *
 * 条件：日线任务已成功、断点早于阈值日期、库内该证券最后一根日线日期等于断点，且证券在市。
 * 这类任务不会被调度器领取（`status = 'success'`），断点也不会自动推进，
 * 需要由同步服务启动时重置为 `pending` 才能重跑。
 * 退市证券（`is_active = 0`）不参与：它们的最后一根日线本就停在退市日。
 * @param thresholdDate 断点阈值（早于该日视为落后）
 */
export function listStalledRawDailyTasks(
  db: MarketDatabase,
  thresholdDate: string
): Array<{ taskKey: string; stockCode: string }> {
  const rows = queryMarketRows(
    `SELECT s.task_key, s.stock_code
     FROM sync_state s
     JOIN securities sec ON sec.code = s.stock_code
     WHERE s.data_kind = 'raw_daily'
       AND s.status = 'success'
       AND s.stock_code IS NOT NULL
       AND s.last_success_date IS NOT NULL
       AND s.last_success_date < ?
       AND sec.is_active = 1
       AND (SELECT MAX(r.trade_date) FROM kline_daily_raw r WHERE r.stock_code = s.stock_code)
           = s.last_success_date
     ORDER BY s.last_success_date, s.stock_code`,
    [thresholdDate],
    db
  );
  return rows.map(row => ({ taskKey: String(row[0]), stockCode: String(row[1]) }));
}

/** 断点晚于库内最后一根日线的任务（疑似被「无 bar 推进终点」误推进） */
export interface AdvancedBreakpointTask {
  taskKey: string;
  stockCode: string;
  /** 当前断点 */
  lastSuccessDate: string;
  /** 库内该证券最后一根原始日线日期 */
  lastBarDate: string;
}

/**
 * 列出断点晚于库内最后一根原始日线的日线任务
 *
 * `last_success_date` 晚于实际最后一根日线，只可能由「区间内无 bar 即把断点推进到终点」产生；
 * 是否可以被安全修回，需要调用方再用停牌区间二次确认。
 */
export function listAdvancedBreakpointTasks(db: MarketDatabase): AdvancedBreakpointTask[] {
  const rows = queryMarketRows(
    `SELECT s.task_key, s.stock_code, s.last_success_date,
            (SELECT MAX(r.trade_date) FROM kline_daily_raw r WHERE r.stock_code = s.stock_code) AS last_bar
     FROM sync_state s
     JOIN securities sec ON sec.code = s.stock_code
     WHERE s.data_kind = 'raw_daily'
       AND s.status = 'success'
       AND s.stock_code IS NOT NULL
       AND s.last_success_date IS NOT NULL
       AND sec.is_active = 1
       AND (SELECT MAX(r.trade_date) FROM kline_daily_raw r WHERE r.stock_code = s.stock_code)
           < s.last_success_date
     ORDER BY s.last_success_date DESC, s.stock_code`,
    [],
    db
  );
  return rows
    .filter(row => row[3] !== null && row[3] !== undefined)
    .map(row => ({
      taskKey: String(row[0]),
      stockCode: String(row[1]),
      lastSuccessDate: String(row[2]),
      lastBarDate: String(row[3]),
    }));
}

/**
 * 把任务断点修回指定日期（只允许往回修，不会推进断点）
 * @returns 受影响行数（0 表示任务不存在或断点已不晚于目标日期）
 */
export function repairTaskBreakpoint(
  db: MarketDatabase,
  taskKey: string,
  lastSuccessDate: string,
  now: number = Math.floor(Date.now() / 1000)
): number {
  return executeMarket(
    `UPDATE sync_state
     SET last_success_date = ?, updated_at = ?
     WHERE task_key = ? AND data_kind = 'raw_daily'
       AND last_success_date IS NOT NULL AND last_success_date > ?`,
    [lastSuccessDate, now, taskKey, lastSuccessDate],
    db
  );
}

/** 读取全部日线任务（增量计划用） */
export function listDailyTasks(
  db: MarketDatabase
): Array<{ stockCode: string | null; dataKind: MarketDataKind; lastSuccessDate: string | null; status: MarketTaskStatus }> {
  const rows = queryMarketRows(
    `SELECT stock_code, data_kind, last_success_date, status FROM sync_state
     WHERE data_kind = 'raw_daily'`,
    [],
    db
  );
  return rows.map(row => ({
    stockCode: row[0] === null ? null : String(row[0]),
    dataKind: String(row[1]) as MarketDataKind,
    lastSuccessDate: row[2] === null ? null : String(row[2]),
    status: String(row[3]) as MarketTaskStatus,
  }));
}

/** 市场级任务的插入批次 */
export function marketLevelTasks(): Array<{ stockCode: null; dataKind: MarketDataKind }> {
  return MARKET_LEVEL_KINDS.map(kind => ({ stockCode: null, dataKind: kind }));
}

function toTaskRow(row: SqlValue[]): MarketTaskRow {
  return {
    taskKey: String(row[0]),
    stockCode: row[1] === null ? null : String(row[1]),
    dataKind: String(row[2]) as MarketDataKind,
    lastSuccessDate: row[3] === null ? null : String(row[3]),
    status: String(row[4]) as MarketTaskStatus,
    retryCount: Number(row[5] ?? 0),
    nextRetryAt: row[6] === null || row[6] === undefined ? null : Number(row[6]) * 1000,
    lastError: row[7] === null || row[7] === undefined ? null : String(row[7]),
  };
}

function toNumber(value: SqlValue | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/* ============================================================
 * 证券行业（V3）：`securities.industry` + `security_industry_sync_state`
 *
 * 行业是「当前值」而非历史快照：写入即覆盖，不保留旧值。
 * 状态与行情任务用的 `sync_state` 完全分离（后者 data_kind 是 CHECK 枚举）。
 * ============================================================ */

/** 行业同步状态 */
export type IndustrySyncState = 'pending' | 'running' | 'success' | 'failed' | 'skipped';

/** 行业同步模式：补齐缺失 / 全量重刷 */
export type IndustrySyncMode = 'missing' | 'all';

/** 待处理行业的证券 */
export interface IndustryPendingCode {
  code: string;
  exchange: MarketExchange;
  /** 已累计的重试次数（无状态记录时为 0） */
  retryCount: number;
}

/** 单只证券的行业写入项 */
export interface IndustryWriteItem {
  code: string;
  industry: string;
  source: string;
  syncedAt: number;
}

/** 行业覆盖率 */
export interface IndustryCoverageRow {
  total: number;
  success: number;
  failed: number;
  skipped: number;
  missing: number;
  lastSyncedAt: number | null;
  staleCount: number;
}

/**
 * 列出待处理行业的证券
 *
 * 只取个股（`type = 'STOCK'`）：场内基金没有公司概况，F10 对它们不返回行业，
 * 纳入只会浪费请求并叠加触发风控的概率。
 * @param mode `missing` 只取行业为空且状态未成功的；`all` 取全部
 * @param options.forceRetryFailed 是否把此前失败的标的重新纳入（默认不纳入，避免反复撞同一错误）
 */
export function listPendingIndustryCodes(
  db: MarketDatabase,
  mode: IndustrySyncMode = 'missing',
  options: { forceRetryFailed?: boolean } = {}
): IndustryPendingCode[] {
  if (mode === 'all') {
    const rows = queryMarketRows(
      `SELECT s.code, s.exchange, COALESCE(st.retry_count, 0)
       FROM securities s
       LEFT JOIN security_industry_sync_state st ON st.code = s.code
       WHERE s.type = 'STOCK'
       ORDER BY s.code`,
      [],
      db
    );
    return rows.map(row => ({
      code: String(row[0]),
      exchange: String(row[1]) as MarketExchange,
      retryCount: Number(row[2] ?? 0),
    }));
  }

  // 行业已有值即视为已完成，不再重复请求；状态缺失（新标的）也要处理
  const statusFilter = options.forceRetryFailed
    ? "(st.status IS NULL OR st.status IN ('pending', 'running', 'failed'))"
    : "(st.status IS NULL OR st.status IN ('pending', 'running'))";
  const rows = queryMarketRows(
    `SELECT s.code, s.exchange, COALESCE(st.retry_count, 0)
     FROM securities s
     LEFT JOIN security_industry_sync_state st ON st.code = s.code
     WHERE s.type = 'STOCK' AND s.industry IS NULL AND ${statusFilter}
     ORDER BY s.code`,
    [],
    db
  );
  return rows.map(row => ({
    code: String(row[0]),
    exchange: String(row[1]) as MarketExchange,
    retryCount: Number(row[2] ?? 0),
  }));
}

/**
 * 批量写入行业并标记成功（单事务）
 *
 * 使用方应按固定批次（如每 50 只）调用，避免长事务与 WAL 膨胀。
 * @returns 实际写入的条数
 */
export function saveIndustryBatch(
  db: MarketDatabase,
  items: readonly IndustryWriteItem[],
  now: number = Math.floor(Date.now() / 1000)
): number {
  if (items.length === 0) {
    return 0;
  }
  let written = 0;
  transactionMarket(() => {
    for (const item of items) {
      executeMarket(
        `UPDATE securities
         SET industry = ?, industry_source = ?, industry_synced_at = ?, updated_at = ?
         WHERE code = ?`,
        [item.industry, item.source, item.syncedAt, now, item.code],
        db
      );
      writeIndustryState(db, item.code, 'success', 0, null, now);
      written += 1;
    }
  }, db);
  return written;
}

/**
 * 记录失败或跳过（单只，单事务）
 * @param status `failed` 可重试；`skipped` 表示接口确认查不到，不再重试
 */
export function markIndustryState(
  db: MarketDatabase,
  code: string,
  status: Exclude<IndustrySyncState, 'success'>,
  options: { retryCount?: number; lastError?: string | null } = {},
  now: number = Math.floor(Date.now() / 1000)
): void {
  transactionMarket(() => {
    writeIndustryState(db, code, status, options.retryCount ?? 0, options.lastError ?? null, now);
  }, db);
}

/** 把进程异常退出遗留的 running 状态重置为 pending（启动或同步开始前调用） */
export function resetInterruptedIndustryStates(
  db: MarketDatabase,
  now: number = Math.floor(Date.now() / 1000)
): number {
  return executeMarket(
    `UPDATE security_industry_sync_state SET status = 'pending', updated_at = ?
     WHERE status = 'running'`,
    [now],
    db
  );
}

/** 读取行业覆盖率与陈旧数量 */
export function getIndustryCoverage(
  db: MarketDatabase,
  staleBefore: number
): IndustryCoverageRow {
  // 只统计个股：基金不参与行业同步，计入分母会让覆盖率永远达不到 100%
  const row = queryMarketRows(
    `SELECT
       (SELECT COUNT(*) FROM securities WHERE type = 'STOCK') AS total,
       (SELECT COUNT(*) FROM securities WHERE type = 'STOCK' AND industry IS NOT NULL) AS success,
       (SELECT COUNT(*) FROM security_industry_sync_state st
         JOIN securities s ON s.code = st.code
         WHERE st.status = 'failed' AND s.type = 'STOCK') AS failed,
       (SELECT COUNT(*) FROM security_industry_sync_state st
         JOIN securities s ON s.code = st.code
         WHERE st.status = 'skipped' AND s.type = 'STOCK') AS skipped,
       (SELECT COUNT(*) FROM securities WHERE type = 'STOCK' AND industry IS NULL) AS missing,
       (SELECT MAX(industry_synced_at) FROM securities WHERE type = 'STOCK') AS last_synced_at,
       (SELECT COUNT(*) FROM securities
         WHERE type = 'STOCK' AND industry_synced_at IS NOT NULL AND industry_synced_at < ?) AS stale`,
    [staleBefore],
    db
  )[0];
  return {
    total: Number(row?.[0] ?? 0),
    success: Number(row?.[1] ?? 0),
    failed: Number(row?.[2] ?? 0),
    skipped: Number(row?.[3] ?? 0),
    missing: Number(row?.[4] ?? 0),
    lastSyncedAt: toNumber(row?.[5]),
    staleCount: Number(row?.[6] ?? 0),
  };
}

/**
 * 列出直连补齐目标：只取本地行业仍为空的个股。
 * 不读任何状态表，失败标的因行业为空会在下次调用时自然重试。
 */
export function listStocksMissingIndustry(
  db: MarketDatabase
): Array<{ code: string; exchange: MarketExchange }> {
  const rows = queryMarketRows(
    `SELECT code, exchange FROM securities
     WHERE type = 'STOCK' AND industry IS NULL
     ORDER BY code`,
    [],
    db
  );
  return rows.map(row => ({
    code: String(row[0]),
    exchange: String(row[1]) as MarketExchange,
  }));
}

/**
 * 只写证券行业列（单事务），不写任何行业同步状态表。
 */
export function saveIndustryValuesOnly(
  db: MarketDatabase,
  items: readonly IndustryWriteItem[],
  now: number = Math.floor(Date.now() / 1000)
): number {
  if (items.length === 0) {
    return 0;
  }
  let written = 0;
  transactionMarket(() => {
    for (const item of items) {
      executeMarket(
        `UPDATE securities
         SET industry = ?, industry_source = ?, industry_synced_at = ?, updated_at = ?
         WHERE code = ?`,
        [item.industry, item.source, item.syncedAt, now, item.code],
        db
      );
      written += 1;
    }
  }, db);
  return written;
}

/** 读取单只证券的行业与同步状态（供分析侧读取） */
export function getSecurityIndustry(
  db: MarketDatabase,
  code: string
): { industry: string | null; source: string | null; syncedAt: number | null } | null {
  const row = queryMarketRows(
    `SELECT industry, industry_source, industry_synced_at FROM securities WHERE code = ?`,
    [code],
    db
  )[0];
  if (!row) {
    return null;
  }
  return {
    industry: row[0] === null || row[0] === undefined ? null : String(row[0]),
    source: row[1] === null || row[1] === undefined ? null : String(row[1]),
    syncedAt: toNumber(row[2]),
  };
}

/* ============================================================
 * 形态相似性分析（只读）
 *
 * 只复用已有列与已有读取路径，不新增表、不新增迁移。
 * ============================================================ */

/** 相似性检索候选池 */
export interface SimilarityCandidatePool {
  /** 通过口径的标的 */
  items: MarketSecurityRow[];
  /** 因场内基金被排除的数量 */
  excludedFund: number;
  /** 因北交所被排除的数量 */
  excludedBj: number;
}

/** 当前名称是否含 ST（含 \*ST / SST / S\*ST）；仅用于给命中打标签，不作为过滤条件 */
export function hasStName(name: string): boolean {
  return name.toUpperCase().includes('ST');
}

/**
 * 构建形态相似性检索的候选池
 *
 * 口径（详见 design D4a）：
 * - 排除场内基金（`isFund()` 为真，与 `type` 列同源）
 * - 排除北交所（`exchange = 'BJ'`）
 * - **不按 ST 过滤**：库内只有当前名称、没有历史 ST 状态，按名称过滤会误删当前 ST 标的的干净历史，
 *   又漏掉已摘帽标的的 ST 时期，反而引入选择偏差；改为在命中上打标签
 * - `is_active = 0` 的退市标的按 `includeInactive` 决定是否保留
 */
export function listSimilarityCandidates(
  db: MarketDatabase,
  options: { includeInactive: boolean }
): SimilarityCandidatePool {
  const rows = listSecurities(db, { activeOnly: !options.includeInactive });
  const pool: SimilarityCandidatePool = { items: [], excludedFund: 0, excludedBj: 0 };
  for (const row of rows) {
    if (isFund(row.code) || row.type === 'FUND') {
      pool.excludedFund += 1;
      continue;
    }
    if (row.exchange === 'BJ') {
      pool.excludedBj += 1;
      continue;
    }
    pool.items.push(row);
  }
  return pool;
}

/** 写状态行（不开事务，由调用方保证事务边界） */
function writeIndustryState(
  db: MarketDatabase,
  code: string,
  status: IndustrySyncState,
  retryCount: number,
  lastError: string | null,
  now: number
): void {
  executeMarket(
    `INSERT INTO security_industry_sync_state
       (code, status, retry_count, last_attempt_at, last_error, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(code) DO UPDATE SET
       status = excluded.status,
       retry_count = excluded.retry_count,
       last_attempt_at = excluded.last_attempt_at,
       last_error = excluded.last_error,
       updated_at = excluded.updated_at`,
    [code, status, retryCount, now, lastError, now],
    db
  );
}
