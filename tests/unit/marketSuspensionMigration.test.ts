import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: () => '',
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
  executeMarket,
  openMarketDatabase,
  queryMarketRows,
  queryMarketValue,
} from '../../electron/marketDatabase';
import { replaceTradingCalendar, saveSecurities } from '../../electron/services/marketRepository';

let dir = '';
let file = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stockanalyzer-suspension-'));
  file = join(dir, 'market_data.db');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('停复牌事件迁移', () => {
  it('v1 旧库升级到 v2 时保留既有证券与日历', () => {
    const first = openMarketDatabase(file, true);
    saveSecurities(
      first,
      [
        {
          code: '600519',
          exchange: 'SH',
          name: '贵州茅台',
          listDate: '2001-08-27',
          delistDate: null,
          isActive: true,
          codeSource: 'manual',
          fetchedAt: 1,
        },
      ],
      1
    );
    replaceTradingCalendar(first, ['2026-11-24'], 'test', 1);
    // 模拟 v1 库：回退 v2 的表与 v3 的列，并把版本号退回 1
    executeMarket('DROP TABLE suspension_events', [], first);
    executeMarket('DROP TABLE security_industry_sync_state', [], first);
    executeMarket('ALTER TABLE securities DROP COLUMN industry', [], first);
    executeMarket('ALTER TABLE securities DROP COLUMN industry_source', [], first);
    executeMarket('ALTER TABLE securities DROP COLUMN industry_synced_at', [], first);
    executeMarket('PRAGMA user_version = 1', [], first);
    first.close();

    const upgraded = openMarketDatabase(file, false);
    expect(Number(queryMarketValue<number>('PRAGMA user_version', [], upgraded))).toBe(3);
    expect(
      queryMarketRows(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'suspension_events'",
        [],
        upgraded
      )
    ).toHaveLength(1);
    expect(
      queryMarketRows('SELECT code FROM securities WHERE code = ?', ['600519'], upgraded)
    ).toHaveLength(1);
    expect(
      queryMarketRows('SELECT trade_date FROM trading_calendar WHERE trade_date = ?', ['2026-11-24'], upgraded)
    ).toHaveLength(1);
    upgraded.close();
  });
});
