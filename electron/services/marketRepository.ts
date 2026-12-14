/**
 * 全市场行情库仓储层：证券、日历、原始日线、复权因子、派生周期、质量记录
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

/** 读取全部证券（可选仅在市或仅退市） */
export function listSecurities(
  db: MarketDatabase,
  options: { activeOnly?: boolean; delistedOnly?: boolean } = {}
): MarketSecurityRow[] {
  if (options.activeOnly && options.delistedOnly) {
    throw new Error('activeOnly 与 delistedOnly 不能同时为 true');
  }
  const where = options.activeOnly
    ? 'WHERE is_active = 1'
    : options.delistedOnly
      ? 'WHERE is_active = 0'
      : '';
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
 * 行业状态表只服务行业同步，行情数据不再维护任务状态。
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
