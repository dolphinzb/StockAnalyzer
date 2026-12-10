/**
 * 证券行业数据同步
 *
 * 数据源：东财 F10 公司概况 `emweb.securities.eastmoney.com` 的 `jbzl[0].EM2016`，
 * 返回三级行业全路径原文，如「食品饮料-饮料-白酒」。
 * 不再使用 push2 的 `f127`：该接口在本机多个网络下被拒（连接失败或持续限流），
 * 且两源取值格式不同（`白酒Ⅱ` vs `食品饮料-饮料-白酒`），混存同一列会让
 * 「同行业」的字符串相等判定失效，因此只保留 emweb 单源，`industry_source` 写 `'eastmoney-f10'`。
 *
 * 请求节奏：单并发 + 1~2 秒随机间隔，接近真人逐页浏览，降低被风控识别为批量抓取的概率。
 * 范围：只处理个股（`type = 'STOCK'`）；场内基金没有公司概况，不参与同步。
 *
 * 本模块只负责「拉取 → 规范化 → 写库 → 写状态」，不含任何相似性/加权逻辑。
 */

import log from 'electron-log';
import type { MarketDatabase } from '../marketDatabase';
import {
  getIndustryCoverage,
  listPendingIndustryCodes,
  listStocksMissingIndustry,
  markIndustryState,
  resetInterruptedIndustryStates,
  saveIndustryBatch,
  saveIndustryValuesOnly,
  type IndustryCoverageRow,
  type IndustryPendingCode,
  type IndustrySyncMode,
  type IndustryWriteItem,
  type MarketExchange,
} from './marketRepository';
import type { MarketHttpFetch } from './marketUniverseService';
import { parseJsonPayload } from './marketUniverseService';
import { toSdkCode } from './marketSdkClient';
import {
  MAX_AUTO_RETRIES,
  computeBackoffDelay,
  createJitteredRateLimiter,
  createPacedRateLimiter,
  intervalMsForRps,
  runWorkerPool,
  type RateLimiter,
} from './marketSyncPolicy';

/** 行业数据来源标识（写入 `securities.industry_source`） */
export const INDUSTRY_SOURCE = 'eastmoney-f10';

/** 行业请求随机间隔下限（毫秒） */
export const INDUSTRY_REQUEST_MIN_INTERVAL_MS = 1000;

/** 行业请求随机间隔上限（毫秒） */
export const INDUSTRY_REQUEST_MAX_INTERVAL_MS = 2000;

/** 行业陈旧阈值：超过该天数视为需要刷新 */
export const INDUSTRY_STALE_DAYS = 180;

/** 批量提交阈值：每处理这么多只提交一次事务 */
const BATCH_SIZE = 50;

/**
 * 默认并发数：固定 1
 *
 * F10 是「按页浏览」型接口，并发只会放大被识别为批量抓取的风险；
 * 真正的节奏由 1~2 秒随机间隔控制，加并发并不能让整批更快跑完。
 */
const DEFAULT_CONCURRENCY = 1;
/** 并发上限：仅供测试/调试覆盖，生产固定 1 */
const MAX_CONCURRENCY = 2;

/**
 * 连续失败熔断阈值
 *
 * 一旦整批被数据源限流，继续撞只会延长封禁：实测连续失败后继续请求，
 * 会让拒绝状态持续数十分钟以上。因此连续失败达到该值就立即收手。
 */
const CONSECUTIVE_FAILURE_LIMIT = 15;

/** 视为「无行业」的占位值（接口会以空串或短横线表示不适用） */
const INDUSTRY_PLACEHOLDERS = new Set([
  '',
  '-',
  '--',
  '---',
  '—',
  '－',
  '无',
  '暂无',
  '未知',
  '不详',
  'N/A',
  'NA',
]);

/** 单只标的的拉取结果 */
export type IndustryFetchOutcome =
  | { status: 'success'; industry: string }
  | { status: 'skipped'; reason: string };

/** 行业同步运行态快照 */
export interface IndustrySyncSnapshot {
  running: boolean;
  mode: IndustrySyncMode | null;
  processed: number;
  total: number;
  startedAt: number | null;
  /** 上次同步被熔断的原因；未被熔断时为 null */
  abortedReason: string | null;
  coverage: IndustryCoverageRow;
}

/** 同步运行态（进程内单例，同一时刻只允许一个同步任务） */
const runtime = {
  running: false,
  mode: null as IndustrySyncMode | null,
  processed: 0,
  total: 0,
  startedAt: null as number | null,
  cancelRequested: false,
  abortedReason: null as string | null,
};

/**
 * 把交易所 + 纯代码转换为 F10 需要的带市场前缀代码
 * 沪市 `sh`、深市 `sz`、北交所 `bj`
 */
export function toF10Code(code: string, exchange: MarketExchange): string {
  return toSdkCode(code, exchange);
}

/**
 * 归一化行业取值：压缩空白、识别占位值
 * @returns 无法视为有效行业时返回 null（不编造行业名）
 */
export function normalizeIndustry(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const text = String(raw).replace(/\s+/g, ' ').trim();
  if (INDUSTRY_PLACEHOLDERS.has(text)) {
    return null;
  }
  return text;
}

/**
 * 从 F10 公司概况响应中提取 `jbzl[0].EM2016`（东财三级行业全路径）
 *
 * `jbzl` 缺失或为空数组时返回 `undefined`；`EM2016` 字段不存在时同样返回 `undefined`
 * （与「存在但为空」区分，后者由判定边界处理）
 */
export function pickF10IndustryField(payload: unknown): unknown {
  if (payload === null || typeof payload !== 'object') {
    return undefined;
  }
  const rows = (payload as Record<string, unknown>).jbzl;
  if (!Array.isArray(rows) || rows.length === 0) {
    return undefined;
  }
  const first: unknown = rows[0];
  if (first === null || typeof first !== 'object') {
    return undefined;
  }
  return (first as Record<string, unknown>).EM2016;
}

/**
 * 拉取单只标的的行业（东财 F10 公司概况）
 *
 * 失败（网络错误、非 JSON、缺 `jbzl` / `EM2016`）以抛错表达，由调用方重试；
 * 请求成功但行业字段明确为空时返回 `skipped`，不重试。
 */
export async function fetchSecurityIndustry(
  deps: { fetchText: MarketHttpFetch },
  code: string,
  exchange: MarketExchange
): Promise<IndustryFetchOutcome> {
  const fullCode = toF10Code(code, exchange);
  const url = `https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/PageAjax?code=${fullCode}&type=HSF10`;
  const text = await deps.fetchText({
    url,
    headers: {
      Referer: `https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/Index?type=web&code=${fullCode}`,
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'X-Requested-With': 'XMLHttpRequest',
    },
  });

  let payload: unknown;
  try {
    payload = parseJsonPayload(text);
  } catch {
    throw new Error('行业接口返回内容不是合法 JSON');
  }

  if (payload === null || typeof payload !== 'object') {
    throw new Error('行业接口返回非对象');
  }

  // jbzl 结构缺失属于「疑似临时失败」，不能当作「确认无行业」，否则会永久跳过
  const rows = (payload as Record<string, unknown>).jbzl;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('行业接口响应缺少 jbzl 结构');
  }

  // 字段整体缺失同样视为接口异常（结构变化、字段下架），交给重试
  const raw = pickF10IndustryField(payload);
  if (raw === undefined) {
    throw new Error('行业接口响应缺少 EM2016 字段');
  }

  // 到这里是接口明确给出「无行业」（空串 / 占位值），记 skipped 不重试
  const industry = normalizeIndustry(raw);
  if (!industry) {
    return { status: 'skipped', reason: '接口明确返回无行业' };
  }
  return { status: 'success', industry };
}

/** 单只拉取 + 至多 3 次退避重试 */
async function fetchWithRetry(
  deps: { fetchText: MarketHttpFetch },
  code: string,
  exchange: MarketExchange,
  limiter: RateLimiter
): Promise<IndustryFetchOutcome> {
  let lastError = '未知错误';
  for (let attempt = 0; attempt <= MAX_AUTO_RETRIES; attempt += 1) {
    if (attempt > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, computeBackoffDelay(attempt)));
    }
    try {
      await limiter.acquire();
      return await fetchSecurityIndustry(deps, code, exchange);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      log.debug(`行业拉取失败 ${code}（第 ${attempt + 1} 次）: ${lastError}`);
    }
  }
  throw new Error(lastError);
}

/** 行业同步是否正在进行 */
export function isIndustrySyncRunning(): boolean {
  return runtime.running;
}

/** 请求取消当前同步（保留已写入的数据） */
export function cancelIndustrySync(): void {
  if (runtime.running) {
    runtime.cancelRequested = true;
  }
}

/**
 * 执行行业同步
 *
 * 同一时刻只允许一个任务：已运行时抛错，由 IPC 层转为可读提示。
 * 取消后保留已完成部分，后续可继续（断点由状态表保证）。
 */
export async function syncIndustries(
  db: MarketDatabase,
  deps: { fetchText: MarketHttpFetch },
  request: {
    mode?: IndustrySyncMode;
    rps?: number;
    forceRetryFailed?: boolean;
    concurrency?: number;
  } = {},
  now: () => number = () => Math.floor(Date.now() / 1000)
): Promise<void> {
  if (runtime.running) {
    throw new Error('行业同步已在进行中');
  }

  const mode = request.mode ?? 'missing';
  // 先把进程异常退出遗留的 running 重置为 pending，否则这些标的会被永久跳过
  resetInterruptedIndustryStates(db, now());

  const pending = listPendingIndustryCodes(db, mode, {
    forceRetryFailed: request.forceRetryFailed ?? false,
  });

  runtime.running = true;
  runtime.mode = mode;
  runtime.processed = 0;
  runtime.total = pending.length;
  runtime.startedAt = now();
  runtime.cancelRequested = false;
  runtime.abortedReason = null;

  /** 连续失败计数：接口可用即归零，达到阈值立即中止本次同步 */
  let consecutiveFailures = 0;

  // 生产路径不传 rps：单并发 + 1~2 秒随机间隔；
  // 显式传 rps 时回退为匀速限速，仅供测试/调试提速使用。
  const limiter = request.rps
    ? createPacedRateLimiter({ intervalMs: intervalMsForRps(request.rps) })
    : createJitteredRateLimiter({
        minIntervalMs: INDUSTRY_REQUEST_MIN_INTERVAL_MS,
        maxIntervalMs: INDUSTRY_REQUEST_MAX_INTERVAL_MS,
      });

  const concurrency = Math.max(
    1,
    Math.min(MAX_CONCURRENCY, Math.floor(request.concurrency ?? DEFAULT_CONCURRENCY))
  );

  try {
    let buffer: IndustryWriteItem[] = [];
    let cursor = 0;

    await runWorkerPool<IndustryPendingCode>({
      concurrency,
      shouldContinue: () => !runtime.cancelRequested && runtime.abortedReason === null,
      claim: () => (cursor < pending.length ? pending[cursor++] : null),
      run: async item => {
        let outcome: IndustryFetchOutcome;
        try {
          outcome = await fetchWithRetry(deps, item.code, item.exchange, limiter);
        } catch (error) {
          markIndustryState(
            db,
            item.code,
            'failed',
            {
              retryCount: MAX_AUTO_RETRIES,
              lastError: error instanceof Error ? error.message : String(error),
            },
            now()
          );
          runtime.processed += 1;
          consecutiveFailures += 1;
          if (consecutiveFailures >= CONSECUTIVE_FAILURE_LIMIT && runtime.abortedReason === null) {
            runtime.abortedReason = `连续 ${CONSECUTIVE_FAILURE_LIMIT} 只失败，疑似被数据源限流，已中止本次同步`;
            log.warn(runtime.abortedReason);
          }
          return;
        }

        // 拿得到响应（无论有行业还是明确无行业），说明接口可用，重置熔断计数
        consecutiveFailures = 0;

        if (outcome.status === 'success') {
          buffer.push({
            code: item.code,
            industry: outcome.industry,
            source: INDUSTRY_SOURCE,
            syncedAt: now(),
          });
          if (buffer.length >= BATCH_SIZE) {
            saveIndustryBatch(db, buffer, now());
            buffer = [];
          }
        } else {
          markIndustryState(db, item.code, 'skipped', { lastError: outcome.reason }, now());
        }
        runtime.processed += 1;
      },
    });

    if (buffer.length > 0) {
      saveIndustryBatch(db, buffer, now());
    }
  } finally {
    runtime.running = false;
    runtime.mode = null;
    runtime.startedAt = null;
    runtime.cancelRequested = false;
  }
}

/**
 * 直连补齐缺失行业（无状态）
 *
 * 只按 `securities.industry IS NULL` 选目标，逐只下载并直接写回行业列；
 * 不读写 security_industry_sync_state，不做断点、重试队列或状态查询。
 * 失败标的仅记日志，因行业仍为空会在下次调用时自然重试。
 */
export async function refreshIndustriesDirect(
  db: MarketDatabase,
  deps: { fetchText: MarketHttpFetch },
  options: {
    limiter?: { random?: () => number; sleep?: (ms: number) => Promise<void> };
    onProgress?: (processed: number, total: number) => void;
  } = {}
): Promise<number> {
  const targets = listStocksMissingIndustry(db);
  if (targets.length === 0) {
    options.onProgress?.(0, 0);
    return 0;
  }
  options.onProgress?.(0, targets.length);

  const limiter = createJitteredRateLimiter({
    minIntervalMs: INDUSTRY_REQUEST_MIN_INTERVAL_MS,
    maxIntervalMs: INDUSTRY_REQUEST_MAX_INTERVAL_MS,
    random: options.limiter?.random,
    sleep: options.limiter?.sleep,
  });
  let buffer: IndustryWriteItem[] = [];
  let written = 0;
  let processed = 0;

  for (const item of targets) {
    try {
      const outcome: IndustryFetchOutcome = await fetchWithRetry(deps, item.code, item.exchange, limiter);
      if (outcome.status === 'success') {
        const now = Math.floor(Date.now() / 1000);
        buffer.push({ code: item.code, industry: outcome.industry, source: INDUSTRY_SOURCE, syncedAt: now });
        if (buffer.length >= BATCH_SIZE) {
          written += saveIndustryValuesOnly(db, buffer, now);
          buffer = [];
        }
      } else {
        log.debug(`直连行业补齐跳过 ${item.code}: ${outcome.reason}`);
      }
    } catch (error) {
      log.warn(
        `直连行业补齐失败 ${item.code}: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      processed += 1;
      options.onProgress?.(processed, targets.length);
    }
  }
  if (buffer.length > 0) {
    written += saveIndustryValuesOnly(db, buffer, Math.floor(Date.now() / 1000));
  }
  log.info(`直连行业补齐完成: 写入 ${written} / ${targets.length} 只`);
  return written;
}

/** 读取行业同步状态与覆盖率 */
export function getIndustrySyncSnapshot(
  db: MarketDatabase,
  now: number = Math.floor(Date.now() / 1000)
): IndustrySyncSnapshot {
  const staleBefore = now - INDUSTRY_STALE_DAYS * 86400;
  return {
    running: runtime.running,
    mode: runtime.mode,
    processed: runtime.processed,
    total: runtime.total,
    startedAt: runtime.startedAt,
    abortedReason: runtime.abortedReason,
    coverage: getIndustryCoverage(db, staleBefore),
  };
}
