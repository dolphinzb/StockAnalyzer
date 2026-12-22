import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 首次加载 sql.js wasm + 落盘，全量并行跑测试时耗时可能超过默认 5s
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

const mockState = vi.hoisted(() => ({ home: '' }));

vi.mock('electron', () => ({
  app: {
    getPath: () => mockState.home,
    getAppPath: () => '',
  },
  BrowserWindow: {
    getAllWindows: () => [],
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

import { runMigrations, setUserVersion } from '../../electron/migrations';
import { SqliteDatabase } from '../../electron/sqliteEngine';

let tempHome = '';

/**
 * 读取数据库文件的 user_version
 */
async function readUserVersion(filePath: string): Promise<number> {
  const database = new SqliteDatabase(filePath);
  const result = database.exec('PRAGMA user_version');
  const version = result.length > 0 ? Number(result[0].values[0][0]) : -1;
  database.close();
  return version;
}

/**
 * 在临时 home 下构造「当前结构但无版本记录」的存量库
 */
async function createLegacyFile(): Promise<string> {
  const database = new SqliteDatabase(':memory:');
  runMigrations(database, { isNewDatabase: true });
  setUserVersion(database, 0);

  const dbDir = join(tempHome, '.stockanalyzer');
  mkdirSync(dbDir, { recursive: true });
  const filePath = join(dbDir, 'stockanalyzer.db');
  writeFileSync(filePath, Buffer.from(database.export()));
  database.close();
  return filePath;
}

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'stockanalyzer-init-'));
  mockState.home = tempHome;
  vi.resetModules();
});

afterEach(async () => {
  // 引擎持有文件句柄，删除临时目录前必须先关闭连接
  try {
    const module = await import('../../electron/database');
    module.closeDatabase();
  } catch {
    // 模块未被当前用例加载时忽略
  }
  vi.resetModules();
  rmSync(tempHome, { recursive: true, force: true });
});

describe('数据库初始化', () => {
  it('库文件不存在时按 V1 结构自建，可正常读写', async () => {
    const { addStock, getWatchlist, initDatabase } = await import('../../electron/database');

    await initDatabase();

    expect(getWatchlist()).toEqual([]);

    const filePath = join(tempHome, '.stockanalyzer', 'stockanalyzer.db');
    expect(existsSync(filePath)).toBe(true);
    expect(await readUserVersion(filePath)).toBe(2);

    addStock({ stockCode: '600519', stockName: '贵州茅台', buyThreshold: 10, sellThreshold: 20 });
    expect(getWatchlist()).toHaveLength(1);
  });

  it('新库允许新增空阈值自选股并保留 null', async () => {
    const { addStock, getWatchlist, initDatabase } = await import('../../electron/database');

    await initDatabase();

    const added = addStock({
      stockCode: '000001',
      stockName: '平安银行',
      buyThreshold: null,
      sellThreshold: null,
    });
    expect(added.buyThreshold).toBeNull();
    expect(added.sellThreshold).toBeNull();
    expect(added.monitorEnabled).toBe(false);
    expect(getWatchlist()[0]).toMatchObject({
      buyThreshold: null,
      sellThreshold: null,
    });
  });

  it('阈值成对规则与开启监控校验在主进程数据层生效', async () => {
    const { addStock, getStockByCode, initDatabase, updateStock } = await import(
      '../../electron/database'
    );

    await initDatabase();

    expect(() =>
      addStock({ stockCode: '600001', stockName: '只填上限', buyThreshold: null, sellThreshold: 20 })
    ).toThrow(/INVALID_THRESHOLD/);
    expect(() =>
      addStock({ stockCode: '600002', stockName: '关系非法', buyThreshold: 20, sellThreshold: 10 })
    ).toThrow(/INVALID_THRESHOLD/);

    const stock = addStock({
      stockCode: '600519',
      stockName: '贵州茅台',
      buyThreshold: null,
      sellThreshold: null,
    });

    expect(() => updateStock(stock.id, { monitorEnabled: true })).toThrow(/INVALID_THRESHOLD/);
    expect(getStockByCode('600519')?.monitorEnabled).toBe(false);

    updateStock(stock.id, { buyThreshold: 10, sellThreshold: 20 });
    expect(updateStock(stock.id, { monitorEnabled: true })?.monitorEnabled).toBe(true);

    expect(() =>
      updateStock(stock.id, { buyThreshold: null, sellThreshold: null })
    ).toThrow(/INVALID_THRESHOLD/);
    expect(getStockByCode('600519')).toMatchObject({
      buyThreshold: 10,
      sellThreshold: 20,
      monitorEnabled: true,
    });

    expect(() => updateStock(stock.id, { buyThreshold: 25 })).toThrow(/INVALID_THRESHOLD/);

    updateStock(stock.id, { monitorEnabled: false });
    const cleared = updateStock(stock.id, { buyThreshold: null, sellThreshold: null });
    expect(cleared).toMatchObject({ buyThreshold: null, sellThreshold: null, monitorEnabled: false });
  });

  it('存量库首次启动写入基线版本并生成迁移备份', async () => {
    const filePath = await createLegacyFile();
    const { initDatabase } = await import('../../electron/database');

    await initDatabase();

    expect(await readUserVersion(filePath)).toBe(2);

    const backups = readdirSync(join(tempHome, '.stockanalyzer')).filter(name =>
      name.startsWith('stockanalyzer.db.bak-')
    );
    expect(backups).toHaveLength(1);
  });

  it('已是最新版本时二次启动不产生迁移备份', async () => {
    const first = await import('../../electron/database');
    await first.initDatabase();
    first.closeDatabase();

    const filePath = join(tempHome, '.stockanalyzer', 'stockanalyzer.db');
    expect(await readUserVersion(filePath)).toBe(2);

    vi.resetModules();
    const second = await import('../../electron/database');
    await second.initDatabase();
    second.closeDatabase();

    expect(await readUserVersion(filePath)).toBe(2);
    const backups = readdirSync(join(tempHome, '.stockanalyzer')).filter(name =>
      name.startsWith('stockanalyzer.db.bak-')
    );
    expect(backups).toHaveLength(0);
  });
});
