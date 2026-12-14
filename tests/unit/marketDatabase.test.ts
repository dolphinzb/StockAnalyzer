import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({ home: '' }));

vi.mock('electron', () => ({
  app: {
    getPath: () => mockState.home,
  },
}));

vi.mock('electron-log', () => ({
  default: {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  },
}));

import {
  closeMarketDatabase,
  getMarketDatabasePath,
  getMarketDb,
  getMarketMeta,
  initMarketDatabase,
  openMarketDatabase,
  queryMarketRows,
  queryMarketValue,
  setMarketMeta,
} from '../../electron/marketDatabase';
import { saveSecurities } from '../../electron/services/marketRepository';

let tempHome = '';

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'stockanalyzer-market-'));
  mockState.home = tempHome;
  vi.resetModules();
});

afterEach(() => {
  closeMarketDatabase();
  vi.resetModules();
  rmSync(tempHome, { recursive: true, force: true });
});

describe('行情库初始化', () => {
  it('新库创建全部表，user_version = 4，且不生成迁移前整库备份', async () => {
    await initMarketDatabase();

    const dbPath = getMarketDatabasePath();
    expect(existsSync(dbPath)).toBe(true);

    const db = openMarketDatabase(':memory:', false);
    // 结构断言在独立内存库上做，避免影响全局连接
    db.close();

    const tables = queryMarketRows(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).map(row => String(row[0]));

    expect(tables).toEqual([
      'adjust_factors',
      'data_quality_issues',
      'kline_daily_raw',
      'kline_monthly_raw',
      'kline_weekly_raw',
      'meta',
      'securities',
      'security_industry_sync_state',
      'suspension_events',
      'trading_calendar',
    ]);

    const version = queryMarketValue<number>('PRAGMA user_version');
    expect(Number(version)).toBe(4);

    // 行情库不做迁移前整库备份
    const backups = readdirSync(join(tempHome, '.stockanalyzer')).filter(name =>
      name.startsWith('market_data.db.bak-')
    );
    expect(backups).toHaveLength(0);
  });

  it('WAL 与 journal_size_limit 已配置', async () => {
    await initMarketDatabase();

    const journalMode = queryMarketRows('PRAGMA journal_mode').map(row => String(row[0]));
    expect(journalMode[0].toLowerCase()).toBe('wal');

    const journalSizeLimit = queryMarketValue<number>('PRAGMA journal_size_limit');
    expect(Number(journalSizeLimit)).toBe(64 * 1024 * 1024);
  });

  it('二次初始化不重复迁移', async () => {
    await initMarketDatabase();
    closeMarketDatabase();
    await initMarketDatabase();

    expect(Number(queryMarketValue<number>('PRAGMA user_version'))).toBe(4);
  });

  it('v3 旧库升级到 v4 时删除 sync_state 并清理 meta 同步键', () => {
    mkdirSync(join(tempHome, '.stockanalyzer'), { recursive: true });
    const dbPath = getMarketDatabasePath();
    const v3 = openMarketDatabase(dbPath, true);
    v3.run('CREATE TABLE sync_state (task_key TEXT PRIMARY KEY, updated_at INTEGER)');
    setMarketMeta(
      { sync_control_state: 'completed', sync_mode: 'full', sync_rps: 5 },
      v3
    );
    v3.run('PRAGMA user_version = 3');
    v3.close();

    const upgraded = openMarketDatabase(dbPath, false);
    expect(
      queryMarketRows(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_state'",
        [],
        upgraded
      )
    ).toHaveLength(0);
    expect(getMarketMeta('sync_control_state', upgraded)).toBeNull();
    expect(getMarketMeta('sync_mode', upgraded)).toBeNull();
    expect(getMarketMeta('sync_rps', upgraded)).toBeNull();
    expect(Number(queryMarketValue<number>('PRAGMA user_version', [], upgraded))).toBe(4);
    upgraded.close();
  });

  it('新增行业列为空且不影响既有证券查询', async () => {
    await initMarketDatabase();

    saveSecurities(getMarketDb(), [
      {
        code: '600519',
        exchange: 'SH',
        name: '贵州茅台',
        listDate: '2001-08-27',
        delistDate: null,
        isActive: true,
        codeSource: 'sse_name',
        fetchedAt: 1_700_000_000,
      },
    ]);

    const row = queryMarketRows(
      'SELECT industry, industry_source, industry_synced_at FROM securities WHERE code = ?',
      ['600519']
    )[0];
    expect(row).toEqual([null, null, null]);

    // 既有列读取不受新增列影响
    const legacy = queryMarketRows(
      'SELECT code, exchange, name, type, is_active FROM securities WHERE code = ?',
      ['600519']
    )[0];
    expect(legacy).toEqual(['600519', 'SH', '贵州茅台', 'STOCK', 1]);
  });
});

