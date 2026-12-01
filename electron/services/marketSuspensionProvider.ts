/**
 * 停复牌数据源适配器。
 *
 * 内置源：东方财富数据中心“停复牌信息”（与 AkShare stock_tfp_em 同源）。
 * 该接口按交易日返回停牌快照；适配器只负责把外部字段归一化，不推断停牌。
 */

import type { MarketHttpFetch } from './marketUniverseService';

/** 停复牌数据源标识 */
export const EASTMONEY_SUSPENSION_SOURCE = 'eastmoney_tfp';
/** 东财数据中心通用数据接口 */
export const EASTMONEY_DATA_API = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
/** 停复牌报表名；来自东财停复牌一览页面 JS 的数据接口配置 */
export const EASTMONEY_SUSPENSION_REPORT = 'RPT_CUSTOM_SUSPEND_DATA_INTERFACE';
/** 单页最大条数 */
export const EASTMONEY_SUSPENSION_PAGE_SIZE = 500;
/** 分页上限，防止异常响应导致无界请求 */
export const EASTMONEY_SUSPENSION_MAX_PAGES = 20;

/** 归一化后的停复牌事件 */
export interface SuspensionEventInput {
  code: string;
  /** YYYY-MM-DD */
  suspendDate: string;
  /** YYYY-MM-DD；仅展示，不关闭区间 */
  expectedResumeDate: string | null;
  /** YYYY-MM-DD；已确认复牌日 */
  actualResumeDate: string | null;
  /**
   * 数据源“停牌截止时间”的日期部分，表示最后一个停牌日（含）。
   * 刷新服务会按交易日历转换成实际复牌日，不直接写入 actual_resume_date。
   */
  lastSuspendedDate?: string | null;
  reason: string | null;
  sourceUpdatedAt: number | null;
}

/** 单日快照 */
export interface SuspensionSnapshot {
  events: SuspensionEventInput[];
  /** 响应结构完整、分页全部取完时为 true；false 时不得据此关闭旧事件 */
  complete: boolean;
}

/** 数据源适配器契约 */
export interface SuspensionProvider {
  readonly id: string;
  /** 数据源的日期参数是否返回当日全量快照；incremental 模式不得用“缺席”关闭事件 */
  readonly snapshotMode: 'snapshot' | 'incremental';
  fetchByDate(date: string): Promise<SuspensionSnapshot>;
}

/** 数据源请求/解析失败 */
export class SuspensionProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SuspensionProviderError';
  }
}

/** 把常见日期格式归一为 YYYY-MM-DD；非法日期返回 null */
export function normalizeSuspensionDate(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return null;
  }
  const text = String(value).trim();
  if (text === '') {
    return null;
  }

  let year: number;
  let month: number;
  let day: number;
  const separated = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(text);
  const compact = /^(\d{4})(\d{2})(\d{2})/.exec(text);
  if (separated) {
    year = Number(separated[1]);
    month = Number(separated[2]);
    day = Number(separated[3]);
  } else if (compact) {
    year = Number(compact[1]);
    month = Number(compact[2]);
    day = Number(compact[3]);
  } else {
    return null;
  }

  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}`;
}

/** 把交易所/数据源代码归一为 6 位数字；无法识别返回 null */
export function normalizeSuspensionCode(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return null;
  }
  const digits = String(value).replace(/\D/g, '');
  if (digits.length < 6) {
    return null;
  }
  return digits.slice(-6);
}

/** 从一行原始数据中按候选键取第一个非空值 */
function pick(value: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    const candidate = value[key];
    if (candidate !== undefined && candidate !== null && String(candidate).trim() !== '') {
      return candidate;
    }
  }
  return null;
}

function normalizeOptionalDate(value: unknown): string | null {
  return normalizeSuspensionDate(value);
}

function normalizeReason(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const text = String(value).trim();
  return text === '' ? null : text;
}

function normalizeSourceUpdatedAt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.floor(value > 10_000_000_000 ? value / 1000 : value);
  }
  if (typeof value === 'string') {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return Math.floor(numeric > 10_000_000_000 ? numeric / 1000 : numeric);
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return Math.floor(parsed / 1000);
    }
  }
  return null;
}

/**
 * 解析单行停复牌数据。
 *
 * 字段候选覆盖东财接口常见的带时间字段与兼容别名；无法识别停牌起始日时跳过该行。
 */
export function parseSuspensionRow(
  raw: Record<string, unknown>,
  tradeDate: string
): SuspensionEventInput | null {
  const code = normalizeSuspensionCode(
    pick(raw, ['SECURITY_CODE', 'SECUCODE', 'CODE', 'STOCK_CODE', 'SYMBOL'])
  );
  const suspendDate = normalizeSuspensionDate(
    pick(raw, [
      'SUSPEND_START_TIME',
      'SUSPEND_START_DATE',
      'SUSPEND_DATE',
      'STOP_DATE',
      'TRADE_DATE',
    ])
  );
  if (!code || !suspendDate || suspendDate > tradeDate) {
    return null;
  }

  const explicitEnd = normalizeOptionalDate(
    pick(raw, ['SUSPEND_END_TIME', 'SUSPEND_END_DATE'])
  );
  const explicitActual = normalizeOptionalDate(
    pick(raw, ['ACTUAL_RESUME_DATE', 'RESUME_ACTUAL_DATE'])
  );
  const expected = normalizeOptionalDate(
    pick(raw, ['PREDICT_RESUME_DATE', 'RESUME_DATE', 'EXPECT_RESUME_DATE', 'EST_RESUME_DATE'])
  );

  let actualResumeDate: string | null =
    explicitActual !== null && explicitActual <= tradeDate ? explicitActual : null;
  let expectedResumeDate = expected;
  if (actualResumeDate !== null && actualResumeDate < suspendDate) {
    actualResumeDate = null;
  }
  if (expectedResumeDate !== null && expectedResumeDate < suspendDate) {
    expectedResumeDate = null;
  }
  const lastSuspendedDate = explicitEnd !== null && explicitEnd >= suspendDate ? explicitEnd : null;

  return {
    code,
    suspendDate,
    expectedResumeDate,
    actualResumeDate,
    lastSuspendedDate,
    reason: normalizeReason(pick(raw, ['SUSPEND_REASON', 'REASON', 'CHANGE_REASON'])),
    sourceUpdatedAt: normalizeSourceUpdatedAt(
      pick(raw, ['UPDATE_TIME', 'UPDATED_AT', 'SOURCE_UPDATED_AT'])
    ),
  };
}

interface EastmoneyPayload {
  success?: boolean;
  code?: number | string;
  message?: string;
  result?: {
    data?: unknown;
    pages?: unknown;
    count?: unknown;
  } | null;
}

/** 解析一页响应；结构不合法时抛错，空数组在结构合法时是有效快照 */
export function parseEastmoneySuspensionPage(
  text: string,
  tradeDate: string
): { events: SuspensionEventInput[]; pages: number; count: number | null; rowCount: number } {
  let payload: EastmoneyPayload;
  try {
    payload = JSON.parse(text) as EastmoneyPayload;
  } catch {
    throw new SuspensionProviderError('停复牌响应不是合法 JSON');
  }

  if (!payload || typeof payload !== 'object' || !payload.result) {
    throw new SuspensionProviderError(
      payload?.message ? `停复牌响应缺少 result: ${payload.message}` : '停复牌响应缺少 result'
    );
  }
  const data = payload.result.data;
  if (!Array.isArray(data)) {
    throw new SuspensionProviderError('停复牌响应 result.data 不是数组');
  }

  const rows = data.filter(
    (item): item is Record<string, unknown> => !!item && typeof item === 'object'
  );
  const events = rows
    .map(item => parseSuspensionRow(item, tradeDate))
    .filter((item): item is SuspensionEventInput => item !== null);

  const pages = Number(payload.result.pages ?? 1);
  const count =
    payload.result.count === undefined || payload.result.count === null
      ? null
      : Number(payload.result.count);
  return {
    events,
    pages: Number.isFinite(pages) && pages > 0 ? Math.floor(pages) : 1,
    count: count !== null && Number.isFinite(count) ? count : null,
    rowCount: rows.length,
  };
}

/** 构造东财停复牌请求 URL */
export function buildEastmoneySuspensionUrl(
  date: string,
  pageNumber = 1,
  pageSize = EASTMONEY_SUSPENSION_PAGE_SIZE,
  reportName = EASTMONEY_SUSPENSION_REPORT
): string {
  const params = new URLSearchParams({
    reportName,
    columns: 'ALL',
    // 页面 JS 使用 (MARKET="全部")(DATETIME='date')；缺 MARKET 时接口返回 9501
    filter: `(MARKET="全部")(DATETIME='${date}')`,
    pageNumber: String(pageNumber),
    pageSize: String(pageSize),
    sortTypes: '-1',
    sortColumns: 'SUSPEND_START_DATE',
    source: 'WEB',
    client: 'WEB',
  });
  return `${EASTMONEY_DATA_API}?${params.toString()}`;
}

export interface EastmoneySuspensionProviderOptions {
  fetchText: MarketHttpFetch;
  /** 覆盖报表名（测试或接口变更时使用） */
  reportName?: string;
  pageSize?: number;
  maxPages?: number;
}

/**
 * 创建东财停复牌适配器。
 *
 * 真实响应验证（2026-11-24 与 2026-11-25，见 tests/fixtures/eastmoney-tfp-*.json）：
 * 11-24 返回 22 条，含 000635（SUSPEND_END_TIME=11-23，PREDICT_RESUME_DATE=11-24）；
 * 11-25 返回 16 条，000635 已消失。消失的 6 只全部是 PREDICT_RESUME_DATE=11-24
 * 的当日复牌记录，而 START_TIME=11-25/11-27/12-01/12-04 的未来停牌两天都在。
 * 结论：DATETIME 生效，返回的是该数据日期的停复牌报表——包含当日仍停牌、当日复牌
 * （次日从报表消失）和未来已公告停牌，不包含 DATETIME 之前已复牌的记录。因此：
 * - 停牌起止以 SUSPEND_START_TIME / SUSPEND_END_TIME 为准；未来停牌由
 *   parseSuspensionRow 过滤，已截止记录由刷新服务按交易日历推导实际复牌日。
 * - snapshotMode='snapshot' 成立：最新报表缺席可关闭事件；但复牌日优先用
 *   SUSPEND_END_TIME 推导的明确日期，缺席仅在无明确复牌日时兜底，避免把复牌日
 *   误记为“发现缺席的交易日”。
 * - 30 日回补确实拿到逐日报表；同日重取用于捕获当天新增/复牌。
 */
export function createEastmoneySuspensionProvider(
  options: EastmoneySuspensionProviderOptions
): SuspensionProvider {
  const pageSize = Math.max(1, options.pageSize ?? EASTMONEY_SUSPENSION_PAGE_SIZE);
  const maxPages = Math.max(1, options.maxPages ?? EASTMONEY_SUSPENSION_MAX_PAGES);
  const reportName = options.reportName ?? EASTMONEY_SUSPENSION_REPORT;

  return {
    id: EASTMONEY_SUSPENSION_SOURCE,
    snapshotMode: 'snapshot',

    async fetchByDate(date: string): Promise<SuspensionSnapshot> {
      const events: SuspensionEventInput[] = [];
      let receivedRows = 0;
      let pages = 1;
      let count: number | null = null;

      for (let page = 1; page <= pages; page += 1) {
        if (page > maxPages) {
          throw new SuspensionProviderError(`停复牌分页超过上限: ${pages} > ${maxPages}`);
        }
        const url = buildEastmoneySuspensionUrl(date, page, pageSize, reportName);
        const text = await options.fetchText({
          url,
          headers: {
            Referer: 'https://data.eastmoney.com/tfpxx/',
            'User-Agent': 'Mozilla/5.0',
          },
        });
        const parsed = parseEastmoneySuspensionPage(text, date);
        events.push(...parsed.events);
        receivedRows += parsed.rowCount;
        if (page === 1) {
          pages = parsed.pages;
          count = parsed.count;
          if (pages > maxPages) {
            throw new SuspensionProviderError(`停复牌分页超过上限: ${pages} > ${maxPages}`);
          }
        }
      }

      if (count !== null && receivedRows < count) {
        // 数量不足说明分页/结构不完整，不能作为关闭事件的依据；
        // 注意比较原始行数而不是过滤后的有效事件数：未来停牌/脏行会被过滤。
        throw new SuspensionProviderError(
          `停复牌快照不完整: 收到 ${receivedRows} 条，接口声明 ${count} 条`
        );
      }

      // 同一快照内按代码+停牌日去重，保留最后出现的记录
      const unique = new Map<string, SuspensionEventInput>();
      for (const event of events) {
        unique.set(`${event.code}:${event.suspendDate}`, event);
      }
      return { events: Array.from(unique.values()), complete: true };
    },
  };
}
