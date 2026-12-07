#!/usr/bin/env node
/**
 * 行业数据补齐运维脚本
 *
 * 用途：在应用之外批量补齐 `securities.industry`，适用于首次上线或长期未同步的场景。
 * 与 `electron/services/industryService.ts` 保持同一套规则：
 *   - 数据源：东财 push2 单股 f127（二级行业名）
 *   - 判定：缺 data / 缺 f127 / rc≠0 / 非 JSON / 超时 → failed（可重试）
 *           明确空串或占位值 → skipped（不重试）
 *   - 断点：状态表 `security_industry_sync_state`，中断后重跑本脚本自动续传
 *
 * 用法：
 *   node scripts/sync-industry.mjs                      # 默认 240 秒、3 rps、补齐缺失
 *   node scripts/sync-industry.mjs --max-seconds 120 --rps 6
 *   node scripts/sync-industry.mjs --mode retry         # 只重试 failed
 *   node scripts/sync-industry.mjs --mode all           # 全量重刷
 *   node scripts/sync-industry.mjs --db <path>          # 指定库文件
 *
 * 注意：本脚本直接写 `market_data.db`，执行前请关闭应用，避免与同步任务并发写入。
 */

import { createRequire } from 'module';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const PLACEHOLDERS = new Set(['', '-', '--', '---', '—', '－', '无', '暂无', '未知', '不详', 'N/A', 'NA']);
const INDUSTRY_SOURCE = 'eastmoney';
const BATCH_SIZE = 50;
/** 单只最多尝试次数：首次 + 2 次重试 */
const MAX_ATTEMPTS = 3;

function parseArgs(argv) {
  const options = { maxSeconds: 240, rps: 2, concurrency: 2, mode: 'missing', dbPath: null };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = argv[i + 1];
    if (key === '--max-seconds' && next) {
      options.maxSeconds = Number(next) || options.maxSeconds;
      i += 1;
    } else if (key === '--rps' && next) {
      options.rps = Math.max(1, Math.min(20, Number(next) || options.rps));
      i += 1;
    } else if (key === '--concurrency' && next) {
      options.concurrency = Math.max(1, Math.min(10, Number(next) || options.concurrency));
      i += 1;
    } else if (key === '--mode' && next) {
      options.mode = ['missing', 'retry', 'all'].includes(next) ? next : 'missing';
      i += 1;
    } else if (key === '--db' && next) {
      options.dbPath = next;
      i += 1;
    }
  }
  const defaultPath = join(homedir(), '.stockanalyzer', 'market_data.db');
  options.dbPath = options.dbPath ?? defaultPath;
  return options;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchIndustry(code, exchange) {
  const secid = `${exchange === 'SH' ? '1' : '0'}.${code}`;
  const url = `https://push2.eastmoney.com/api/qt/stock/get?secid=${secid}&fields=f57,f58,f127`;
  const response = await fetch(url, {
    headers: { Referer: 'https://quote.eastmoney.com/', 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();

  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('返回内容不是合法 JSON');
  }
  if (payload === null || typeof payload !== 'object') {
    throw new Error('返回非对象');
  }
  const rc = payload.rc;
  if (rc !== undefined && rc !== null && Number(rc) !== 0) {
    throw new Error(`rc=${String(rc)}`);
  }
  const data = payload.data;
  if (data === null || typeof data !== 'object') {
    throw new Error('缺少 data 结构');
  }
  const raw = data.f127;
  if (raw === undefined) {
    throw new Error('缺少 f127 字段');
  }
  const industry = String(raw).replace(/\s+/g, ' ').trim();
  if (PLACEHOLDERS.has(industry)) {
    return { status: 'skipped' };
  }
  return { status: 'success', industry };
}

/**
 * 拉取单只标的，失败后立即重试
 *
 * 不做退避等待：每次尝试前都走同一个限速令牌，
 * 因此重试本身也遵守"每秒最多一个请求"，靠限速器而非 sleep 控制节奏。
 */
async function fetchWithRetry(code, exchange, beforeAttempt) {
  let lastError = '未知错误';
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    await beforeAttempt();
    try {
      return await fetchIndustry(code, exchange);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  throw new Error(lastError);
}

function main() {
  const options = parseArgs(process.argv.slice(2));

  if (!existsSync(options.dbPath)) {
    console.error(`行情库不存在：${options.dbPath}\n请先启动一次应用完成初始化。`);
    process.exit(1);
  }

  const db = new Database(options.dbPath);
  db.pragma('busy_timeout = 10000');
  db.pragma('journal_mode = WAL');

  const version = db.pragma('user_version', { simple: true });
  if (Number(version) < 3) {
    console.error(`行情库版本为 ${version}，低于 3。请先启动应用完成迁移再运行本脚本。`);
    db.close();
    process.exit(1);
  }

  const now = () => Math.floor(Date.now() / 1000);

  // 进程异常退出遗留的 running 一律重置，避免这些标的被永久跳过
  const resetRunning = db.prepare(
    "UPDATE security_industry_sync_state SET status = 'pending', updated_at = ? WHERE status = 'running'"
  );
  resetRunning.run(now());

  const selectPending = db.prepare(`
    SELECT s.code, s.exchange
    FROM securities s
    LEFT JOIN security_industry_sync_state st ON st.code = s.code
    WHERE s.industry IS NULL
      AND (st.status IS NULL OR st.status IN ('pending', 'running'))
    ORDER BY s.code
  `);
  const selectAll = db.prepare('SELECT code, exchange FROM securities ORDER BY code');
  const selectRetry = db.prepare(`
    SELECT s.code, s.exchange
    FROM securities s
    JOIN security_industry_sync_state st ON st.code = s.code
    WHERE s.industry IS NULL AND st.status = 'failed'
    ORDER BY s.code
  `);

  const rows =
    options.mode === 'all' ? selectAll.all() : options.mode === 'retry' ? selectRetry.all() : selectPending.all();

  const updateIndustry = db.prepare(
    'UPDATE securities SET industry = ?, industry_source = ?, industry_synced_at = ?, updated_at = ? WHERE code = ?'
  );
  const upsertState = db.prepare(`
    INSERT INTO security_industry_sync_state
      (code, status, retry_count, last_attempt_at, last_error, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET
      status = excluded.status,
      retry_count = excluded.retry_count,
      last_attempt_at = excluded.last_attempt_at,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `);

  const writeBatch = db.transaction(items => {
    for (const item of items) {
      updateIndustry.run(item.industry, INDUSTRY_SOURCE, item.syncedAt, now(), item.code);
      upsertState.run(item.code, 'success', 0, now(), null, now());
    }
  });
  const markState = db.prepare(`
    INSERT INTO security_industry_sync_state
      (code, status, retry_count, last_attempt_at, last_error, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET
      status = excluded.status,
      retry_count = excluded.retry_count,
      last_attempt_at = excluded.last_attempt_at,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `);

  const intervalMs = Math.floor(1000 / options.rps);
  const deadline = Date.now() + options.maxSeconds * 1000;

  const stats = { ok: 0, skipped: 0, failed: 0, processed: 0 };
  let buffer = [];
  let interrupted = false;

  process.on('SIGINT', () => {
    interrupted = true;
  });

  return (async () => {
    console.log(
      `模式=${options.mode} 待处理=${rows.length} 限速=${options.rps}rps 上限=${options.maxSeconds}s 库=${options.dbPath}`
    );

    // 连续失败熔断：整批被限流时继续撞只会延长封禁
    const FAILURE_LIMIT = 15;
    let consecutiveFailures = 0;
    let abortedReason = null;

    // 全局匀速令牌：并发下仍保证总发起速率不超过 rps
    let nextSlot = Date.now();
    const acquire = async () => {
      const current = Date.now();
      const waitMs = Math.max(0, nextSlot - current);
      nextSlot = Math.max(current, nextSlot) + intervalMs;
      if (waitMs > 0) {
        await sleep(waitMs);
      }
    };

    const handle = async row => {
      if (interrupted || Date.now() >= deadline) {
        return;
      }
      let outcome;
      try {
        outcome = await fetchWithRetry(row.code, row.exchange, acquire);
      } catch (error) {
        markState.run(
          row.code,
          'failed',
          MAX_ATTEMPTS - 1,
          now(),
          String(error && error.message ? error.message : error),
          now()
        );
        stats.failed += 1;
        stats.processed += 1;
        consecutiveFailures += 1;
        if (consecutiveFailures >= FAILURE_LIMIT && abortedReason === null) {
          abortedReason = `连续 ${FAILURE_LIMIT} 只失败，疑似被数据源限流，已中止本次同步`;
          console.log(`\n${abortedReason}`);
          console.log('请稍后再试；频繁重试会延长限制时间。');
        }
        return;
      }

      // 拿得到响应（无论有行业还是明确无行业），说明接口可用
      consecutiveFailures = 0;

      if (outcome.status === 'success') {
        buffer.push({ code: row.code, industry: outcome.industry, syncedAt: now() });
        stats.ok += 1;
        if (buffer.length >= BATCH_SIZE) {
          writeBatch(buffer);
          buffer = [];
        }
      } else {
        markState.run(row.code, 'skipped', 0, now(), '接口明确返回无行业', now());
        stats.skipped += 1;
      }
      stats.processed += 1;

      if (stats.processed % 100 === 0) {
        const elapsed = Math.max(1, Math.round((Date.now() - (deadline - options.maxSeconds * 1000)) / 1000));
        console.log(
          `进度 ${stats.processed}/${rows.length} 成功=${stats.ok} 跳过=${stats.skipped} 失败=${stats.failed} 用时=${elapsed}s`
        );
      }
    };

    let cursor = 0;
    const workers = Array.from({ length: options.concurrency }, async () => {
      while (!interrupted && abortedReason === null && Date.now() < deadline) {
        const index = cursor;
        cursor += 1;
        if (index >= rows.length) {
          return;
        }
        await handle(rows[index]);
      }
    });
    await Promise.all(workers);

    if (interrupted) {
      console.log('\n收到中断信号，停止后续请求；已处理的进度已写入。');
    } else if (Date.now() >= deadline && cursor < rows.length) {
      console.log('\n达到时间上限，已停止；重新执行本脚本可自动续跑。');
    }

    if (buffer.length > 0) {
      writeBatch(buffer);
    }

    const coverage = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM securities) AS total,
           (SELECT COUNT(*) FROM securities WHERE industry IS NOT NULL) AS success,
           (SELECT COUNT(*) FROM securities WHERE industry IS NULL) AS missing`
      )
      .get();

    console.log(
      `\n本轮：处理 ${stats.processed} 成功 ${stats.ok} 跳过 ${stats.skipped} 失败 ${stats.failed}`
    );
    console.log(`全库：总 ${coverage.total} 有行业 ${coverage.success} 缺失 ${coverage.missing}`);
    db.close();
    process.exitCode = stats.failed > 0 ? 2 : 0;
  })();
}

main();
