/**
 * 行情库基础访问层（**无 electron 依赖**）
 *
 * 拆分动机：`marketRepository` 及其上层（含 `worker_threads` 中的
 * `analysisService`）只需要「连接原语 + 元数据」，不应被
 * `marketDatabase.ts` 里的 `app.getPath` / `electron-log` 拖着引入 electron。
 *
 * 职责边界：
 * - 本文件：SQL 原语、事务、meta、默认句柄注册表、PRAGMA 常量
 * - `marketDatabase.ts`：app 路径解析、迁移、快照导出等主进程专属职责，
 *   并 re-export 本文件的全部原语（既有调用点零改动）
 * - worker 不使用默认句柄：显式传 `target` 或直接 `new SqliteDatabase(path, { readonly: true })`
 */

import type { DatabaseLike, SqlValue } from './sqliteEngine';

/** 行情库句柄类型（引擎最小接口，测试可注入内存库） */
export type MarketDatabase = DatabaseLike;

/** 行情库额外 PRAGMA：WAL + 适中的 fsync + 长锁等待 + 64MB WAL 上限 */
export const MARKET_PRAGMAS: Array<[string, string | number]> = [
  ['journal_mode', 'WAL'],
  ['synchronous', 'NORMAL'],
  ['busy_timeout', 10000],
  ['journal_size_limit', 64 * 1024 * 1024],
  ['temp_store', 'MEMORY'],
];

/** 默认句柄：主进程 `initMarketDatabase` 时注入；worker 不使用（显式传 target） */
let defaultDb: MarketDatabase | null = null;

/** 注册/注销默认行情库句柄（主进程专属，worker 不调用） */
export function setDefaultMarketDatabase(db: MarketDatabase | null): void {
  defaultDb = db;
}

/** @throws 未初始化时抛错，避免降级为业务库或空库 */
function requireDefaultDb(): MarketDatabase {
  if (!defaultDb) {
    throw new Error('行情库未初始化');
  }
  return defaultDb;
}

/**
 * 查询并返回行数组
 */
export function queryMarketRows(
  sql: string,
  params: unknown[] = [],
  target?: MarketDatabase
): SqlValue[][] {
  const database = target ?? requireDefaultDb();
  const result = params.length > 0 ? database.exec(sql, params as never) : database.exec(sql);
  if (result.length === 0) {
    return [];
  }
  return result[0].values as SqlValue[][];
}

/**
 * 查询首行首列
 */
export function queryMarketValue<T = SqlValue>(
  sql: string,
  params: unknown[] = [],
  target?: MarketDatabase
): T | null {
  const rows = queryMarketRows(sql, params, target);
  if (rows.length === 0 || rows[0].length === 0) {
    return null;
  }
  return rows[0][0] as T;
}

/**
 * 执行写语句并返回受影响行数
 */
export function executeMarket(
  sql: string,
  params: unknown[] = [],
  target?: MarketDatabase
): number {
  const database = target ?? requireDefaultDb();
  if (params.length > 0) {
    database.run(sql, params as never);
  } else {
    database.run(sql);
  }
  return database.getRowsModified();
}

/**
 * 在单个事务内执行；抛错回滚并向上抛出
 * 行情库写入一律走本函数，保证「单任务事务」语义
 */
export function transactionMarket<T>(fn: () => T, target?: MarketDatabase): T {
  const database = target ?? requireDefaultDb();
  database.run('BEGIN');
  try {
    const result = fn();
    database.run('COMMIT');
    return result;
  } catch (error) {
    try {
      database.run('ROLLBACK');
    } catch (rollbackError) {
      // core 层无 electron-log 可用，回滚失败直接走 stderr
      console.error('transactionMarket: 回滚失败', rollbackError);
    }
    throw error;
  }
}

/** 读取单个 meta 值 */
export function getMarketMeta(key: string, target?: MarketDatabase): string | null {
  return queryMarketValue<string>('SELECT value FROM meta WHERE key = ?', [key], target);
}

/**
 * 写入/覆盖 meta 键值
 * @param entries 键值对（值为 null 时删除该键）
 */
export function setMarketMeta(
  entries: Record<string, string | number | null>,
  target?: MarketDatabase
): void {
  const now = Math.floor(Date.now() / 1000);
  for (const [key, value] of Object.entries(entries)) {
    if (value === null) {
      executeMarket('DELETE FROM meta WHERE key = ?', [key], target);
      continue;
    }
    executeMarket(
      `INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, String(value), now],
      target
    );
  }
}
