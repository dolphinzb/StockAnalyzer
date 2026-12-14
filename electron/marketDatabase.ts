/**
 * 全市场行情库 `market_data.db` 连接与基础访问层
 *
 * 职责边界：
 * - 只负责「独立连接 + PRAGMA + 版本化迁移 + 原语 + 元数据」
 * - 不得与业务库 `stockanalyzer.db` 混用连接，不使用 ATTACH 后省略库名
 * - 业务语义（证券、日线、因子）由 `services/marketRepository.ts` 承载
 */

import { app } from 'electron';
import log from 'electron-log';
import { existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import { SqliteDatabase } from './sqliteEngine';
import {
  MARKET_PRAGMAS,
  setDefaultMarketDatabase,
  queryMarketRows,
  queryMarketValue,
  executeMarket,
  setMarketMeta,
  type MarketDatabase,
} from './marketDatabaseCore';
import { getMarketMigrationsDir, runMigrations } from './migrations';

/**
 * 基础访问层已抽到 `marketDatabaseCore.ts`（无 electron 依赖，供 worker 复用）；
 * 这里 re-export 保持既有调用点不变。
 */
export {
  executeMarket,
  getMarketMeta,
  queryMarketRows,
  queryMarketValue,
  setMarketMeta,
  transactionMarket,
} from './marketDatabaseCore';
export type { MarketDatabase } from './marketDatabaseCore';

let marketDb: MarketDatabase | null = null;

/**
 * 行情库文件路径：`~/.stockanalyzer/market_data.db`
 */
export function getMarketDatabasePath(): string {
  return join(app.getPath('home'), '.stockanalyzer', 'market_data.db');
}

/**
 * 打开行情库并应用 PRAGMA（不改结构）
 * @param filename 数据库文件路径或 `:memory:`
 * @param isNewFile 是否为新文件（用于迁移基线判定）
 * @returns 数据库句柄
 */
export function openMarketDatabase(filename: string, isNewFile: boolean): MarketDatabase {
  const database = new SqliteDatabase(filename);
  for (const [name, value] of MARKET_PRAGMAS) {
    try {
      database.run(`PRAGMA ${name} = ${String(value)}`);
    } catch (error) {
      log.debug(`行情库 PRAGMA ${name} 设置未生效: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  runMigrations(database, { isNewDatabase: isNewFile, dir: getMarketMigrationsDir() });
  return database;
}

/**
 * 初始化行情库（应用启动时调用）
 * - 不生成迁移前整库备份：迁移失败由事务回滚保证结构一致性
 * - 初始化完成后做一次 WAL checkpoint，避免 WAL 长期增长
 */
export async function initMarketDatabase(): Promise<void> {
  if (marketDb) {
    return;
  }

  const dbPath = getMarketDatabasePath();
  log.info(`初始化行情库: ${dbPath}`);

  const dir = join(dbPath, '..');
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const fileExisted = existsSync(dbPath);
  marketDb = openMarketDatabase(dbPath, !fileExisted);
  // 注册默认句柄（core 层），既有 queryMarketRows/executeMarket 等调用无需传 target
  setDefaultMarketDatabase(marketDb);
  checkpointMarketDatabase();
  log.info('行情库初始化完成');
}

/**
 * 获取行情库句柄
 * @throws 未初始化时抛错，避免降级为业务库或空库
 */
export function getMarketDb(): MarketDatabase {
  if (!marketDb) {
    throw new Error('行情库未初始化');
  }
  return marketDb;
}

/** 关闭行情库连接（WAL 在关闭时合并） */
export function closeMarketDatabase(): void {
  if (!marketDb) {
    return;
  }
  try {
    checkpointMarketDatabase();
    marketDb.close();
  } catch (error) {
    log.error('关闭行情库失败:', error);
  } finally {
    marketDb = null;
    setDefaultMarketDatabase(null);
  }
}

/**
 * 执行 WAL checkpoint（TRUNCATE），把 WAL 内容合回主库并截断
 * @param target 目标数据库，缺省取全局行情库
 */
export function checkpointMarketDatabase(target?: MarketDatabase): void {
  const database = target ?? marketDb;
  if (!database) {
    return;
  }
  try {
    database.run('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch (error) {
    log.debug(`行情库 WAL checkpoint 未生效: ${error instanceof Error ? error.message : String(error)}`);
  }
}
