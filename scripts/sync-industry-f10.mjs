#!/usr/bin/env node
/**
 * 行业数据补齐脚本（东财 F10 通道）
 *
 * 背景：`push2.eastmoney.com` 在多个网络下均不可用，但同公司的
 * `emweb.securities.eastmoney.com`（F10 公司概况）正常，因此改用该通道。
 *
 * 差异（相对 push2 f127）：
 *   - f127 返回二级行业名，如「白酒Ⅱ」
 *   - F10 的 EM2016 返回三级全路径，如「食品饮料-饮料-白酒」
 * 两者格式不同，不能混存；`industry_source` 会写成 `eastmoney-f10` 以便区分。
 *
 * 用法：
 *   node scripts/sync-industry-f10.mjs --limit 20            # 只跑 20 只，验证通道稳定性
 *   node scripts/sync-industry-f10.mjs --max-seconds 3600    # 长跑
 *   node scripts/sync-industry-f10.mjs --mode all            # 覆盖已有行业值
 */

import { createRequire } from 'module';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const INDUSTRY_SOURCE = 'eastmoney-f10';
/**
 * 请求间隔：每次 1~3 秒随机（平均 2 秒）
 *
 * 用随机而不用固定节奏，是因为固定间隔本身就是最明显的机器特征；
 * 随机化后与真人逐页浏览的节奏接近。
 */
const REQUEST_INTERVAL_MIN_MS = 1000;
const REQUEST_INTERVAL_MAX_MS = 2000;
const randomIntervalMs = () =>
  REQUEST_INTERVAL_MIN_MS +
  Math.floor(Math.random() * (REQUEST_INTERVAL_MAX_MS - REQUEST_INTERVAL_MIN_MS + 1));
const BATCH_SIZE = 20;
const MAX_ATTEMPTS = 3;
const FAILURE_LIMIT = 15;
const PLACEHOLDERS = new Set(['', '-', '--', '—', '无', '暂无', '未知', '不详', 'N/A', 'NA']);

function parseArgs(argv) {
  const options = { maxSeconds: 3600, concurrency: 1, mode: 'missing', limit: 0, dbPath: null };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = argv[i + 1];
    if (key === '--max-seconds' && next) {
      options.maxSeconds = Number(next) || options.maxSeconds;
      i += 1;
    } else if (key === '--concurrency' && next) {
      options.concurrency = Math.max(1, Math.min(6, Number(next) || options.concurrency));
      i += 1;
    } else if (key === '--mode' && next) {
      options.mode = next === 'all' ? 'all' : 'missing';
      i += 1;
    } else if (key === '--limit' && next) {
      options.limit = Math.max(0, Number(next) || 0);
      i += 1;
    } else if (key === '--db' && next) {
      options.dbPath = next;
      i += 1;
    }
  }
  options.dbPath = options.dbPath ?? join(homedir(), '.stockanalyzer', 'market_data.db');
  return options;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchF10Industry(code, exchange) {
  const prefix = exchange === 'SH' ? 'sh' : exchange === 'BJ' ? 'bj' : 'sz';
  const full = `${prefix}${code}`;
  const url = `https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/PageAjax?code=${full}&type=HSF10`;
  const response = await fetch(url, {
    headers: {
      Referer: `https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/Index?type=web&code=${full}`,
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'X-Requested-With': 'XMLHttpRequest',
    },
    signal: AbortSignal.timeout(25000),
  });
  const text = await response.text();

  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`返回非 JSON（status ${response.status}）`);
  }
  if (payload === null || typeof payload !== 'object') {
    throw new Error('返回非对象');
  }
  const rows = payload.jbzl;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('响应缺少 jbzl 结构');
  }
  const raw = rows[0]?.EM2016;
  if (raw === undefined) {
    // 字段缺失说明接口结构异常，按失败处理以便重试
    throw new Error('响应缺少 EM2016 字段');
  }
  const industry = String(raw).replace(/\s+/g, ' ').trim();
  if (PLACEHOLDERS.has(industry)) {
    return { status: 'skipped' };
  }
  return { status: 'success', industry };
}

async function fetchWithRetry(code, exchange, beforeAttempt) {
  let lastError = '未知错误';
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    await beforeAttempt();
    try {
      return await fetchF10Industry(code, exchange);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  throw new Error(lastError);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!existsSync(options.dbPath)) {
    console.error(`行情库不存在：${options.dbPath}`);
    process.exit(1);
  }

  const db = new Database(options.dbPath);
  db.pragma('busy_timeout = 10000');
  db.pragma('journal_mode = WAL');

  const version = db.pragma('user_version', { simple: true });
  if (Number(version) < 3) {
    console.error(`行情库版本为 ${version}，低于 3，请先启动应用完成迁移`);
    db.close();
    process.exit(1);
  }

  const now = () => Math.floor(Date.now() / 1000);
  db.prepare("UPDATE security_industry_sync_state SET status='pending', updated_at=? WHERE status='running'").run(now());

  // 场内基金（ETF/LOF）没有公司概况，F10 对其不返回 jbzl 结构，请求必然失败；
  // 行业只对个股有意义，直接在 SQL 层排除，避免它们把熔断计数撞满
  const rows =
    options.mode === 'all'
      ? db.prepare("SELECT code, exchange FROM securities WHERE type = 'STOCK' ORDER BY code").all()
      : db
          .prepare(
            "SELECT code, exchange FROM securities WHERE industry IS NULL AND type = 'STOCK' ORDER BY code"
          )
          .all();
  const targets = options.limit > 0 ? rows.slice(0, options.limit) : rows;

  const update = db.prepare(
    'UPDATE securities SET industry=?, industry_source=?, industry_synced_at=?, updated_at=? WHERE code=?'
  );
  const upsertState = db.prepare(`
    INSERT INTO security_industry_sync_state (code, status, retry_count, last_attempt_at, last_error, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET
      status=excluded.status, retry_count=excluded.retry_count,
      last_attempt_at=excluded.last_attempt_at, last_error=excluded.last_error, updated_at=excluded.updated_at
  `);
  const writeBatch = db.transaction(items => {
    for (const item of items) {
      update.run(item.industry, INDUSTRY_SOURCE, item.syncedAt, now(), item.code);
      upsertState.run(item.code, 'success', 0, now(), null, now());
    }
  });

  const deadline = Date.now() + options.maxSeconds * 1000;
  const stats = { ok: 0, skipped: 0, failed: 0, processed: 0 };
  let buffer = [];
  let consecutiveFailures = 0;
  let abortedReason = null;
  let interrupted = false;
  process.on('SIGINT', () => {
    interrupted = true;
  });

  let nextSlot = Date.now();
  const acquire = async () => {
    const current = Date.now();
    const waitMs = Math.max(0, nextSlot - current);
    // 每次重新抽一个 1~3 秒的间隔，避免固定节奏
    nextSlot = Math.max(current, nextSlot) + randomIntervalMs();
    if (waitMs > 0) await sleep(waitMs);
  };

  return (async () => {
    console.log(
      `模式=${options.mode} 待处理=${targets.length} 间隔=${REQUEST_INTERVAL_MIN_MS}~${REQUEST_INTERVAL_MAX_MS}ms 随机（平均 1.5 秒） 上限=${options.maxSeconds}s 库=${options.dbPath}`
    );

    const handle = async row => {
      if (interrupted || abortedReason !== null || Date.now() >= deadline) {
        return;
      }
      let outcome;
      try {
        outcome = await fetchWithRetry(row.code, row.exchange, acquire);
      } catch (error) {
        upsertState.run(row.code, 'failed', MAX_ATTEMPTS - 1, now(), String(error?.message ?? error), now());
        stats.failed += 1;
        stats.processed += 1;
        consecutiveFailures += 1;
        if (consecutiveFailures >= FAILURE_LIMIT && abortedReason === null) {
          abortedReason = `连续 ${FAILURE_LIMIT} 只失败，已中止本次同步`;
          console.log(`\n${abortedReason}`);
        }
        return;
      }

      consecutiveFailures = 0;
      if (outcome.status === 'success') {
        buffer.push({ code: row.code, industry: outcome.industry, syncedAt: now() });
        stats.ok += 1;
        if (buffer.length >= BATCH_SIZE) {
          writeBatch(buffer);
          buffer = [];
        }
      } else {
        upsertState.run(row.code, 'skipped', 0, now(), 'F10 未返回行业', now());
        stats.skipped += 1;
      }
      stats.processed += 1;

      if (stats.processed % 20 === 0) {
        const elapsed = Math.max(1, Math.round((Date.now() - (deadline - options.maxSeconds * 1000)) / 1000));
        console.log(
          `进度 ${stats.processed}/${targets.length} 成功=${stats.ok} 跳过=${stats.skipped} 失败=${stats.failed} 用时=${elapsed}s`
        );
      }
    };

    let cursor = 0;
    const workers = Array.from({ length: options.concurrency }, async () => {
      while (!interrupted && abortedReason === null && Date.now() < deadline) {
        const index = cursor;
        cursor += 1;
        if (index >= targets.length) {
          return;
        }
        await handle(targets[index]);
      }
    });
    await Promise.all(workers);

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
