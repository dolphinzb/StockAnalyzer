import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteDatabase, type DatabaseLike as Database } from '../../electron/sqliteEngine';

vi.mock('electron', () => ({
  app: { getPath: () => '', getAppPath: () => '' },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('electron-log', () => ({
  default: {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  },
}));

import { runMigrations } from '../../electron/migrations';
import {
  deleteTradeRecord,
  rebuildHoldingChain,
  updateTradeRecord,
  type UpdateTradeInput,
} from '../../electron/database';
import { recalculateBalancesFrom } from '../../electron/services/fundService';
import { calcHoldingPrice, calcStockBuyAmount } from '../../electron/services/tradeService';

let database: Database;

const STOCK_CODE = '000001';

interface ChainRow {
  id: number;
  tradeDate: string;
  holdingCount: number;
  holdingPrice: number;
}

function readChain(): ChainRow[] {
  const result = database.exec(
    `SELECT id, trade_date, holding_count, holding_price FROM trade_record WHERE stock_code = ? ORDER BY trade_date ASC, id ASC`,
    [STOCK_CODE]
  );
  if (result.length === 0) {
    return [];
  }
  return result[0].values.map(row => ({
    id: Number(row[0]),
    tradeDate: String(row[1]),
    holdingCount: Number(row[2]),
    holdingPrice: Number(row[3]),
  }));
}

function readTransfer(tradeRecordId: number): { amount: number; balance: number; date: string } | null {
  const result = database.exec(
    `SELECT amount, account_balance, transfer_date FROM transfer_records WHERE trade_record_id = ?`,
    [tradeRecordId]
  );
  if (result.length === 0) {
    return null;
  }
  const row = result[0].values[0];
  return { amount: Number(row[0]), balance: Number(row[1]), date: String(row[2]) };
}

function transferCount(): number {
  const result = database.exec('SELECT COUNT(*) FROM transfer_records');
  return Number(result[0].values[0][0]);
}

function seed(): void {
  const trades = [
    { id: 1, date: '2026-01-01', price: 10 },
    { id: 2, date: '2026-01-02', price: 12 },
    { id: 3, date: '2026-01-03', price: 14 },
  ];
  for (const trade of trades) {
    database.run(
      `INSERT INTO trade_record (id, stock_code, stock_name, trade_date, trade_type, trade_price, trade_count, holding_count, holding_price)
       VALUES (?, ?, '测试股票', ?, 'BUY', ?, 100, 0, 0)`,
      [trade.id, STOCK_CODE, trade.date, trade.price]
    );
    database.run(
      `INSERT INTO transfer_records (transfer_date, amount, type, account_balance, trade_record_id)
       VALUES (?, ?, 'STOCK_BUY', 0, ?)`,
      [trade.date, calcStockBuyAmount(trade.price, 100, STOCK_CODE), trade.id]
    );
  }
  rebuildHoldingChain(STOCK_CODE, { target: database });
  recalculateBalancesFrom(database, '2026-01-01');
}

function editInput(id: number, overrides: Partial<UpdateTradeInput> = {}): UpdateTradeInput {
  return {
    id,
    stockCode: STOCK_CODE,
    stockName: '测试股票',
    tradeType: 'BUY',
    tradeDate: '2026-01-02',
    tradePrice: 12,
    tradeCount: 100,
    ...overrides,
  };
}

beforeEach(async () => {
  database = new SqliteDatabase(':memory:');
  runMigrations(database, { isNewDatabase: true });
  seed();
});

afterEach(() => {
  database.close();
});

describe('编辑交易后重放持仓快照链', () => {
  it('修改中间一笔价格后，该笔及之后全部按新价格递推', () => {
    const before = readChain();
    updateTradeRecord(editInput(2, { tradePrice: 20 }), { target: database });
    const after = readChain();

    const first = calcHoldingPrice(null, 'BUY', 10, 100, STOCK_CODE);
    const second = calcHoldingPrice(
      { ...before[0], holdingCount: first.holdingCount, holdingPrice: first.holdingPrice } as never,
      'BUY', 20, 100, STOCK_CODE
    );
    const third = calcHoldingPrice(
      { ...after[1], holdingCount: second.holdingCount, holdingPrice: second.holdingPrice } as never,
      'BUY', 14, 100, STOCK_CODE
    );

    expect(after[0].holdingPrice).toBe(before[0].holdingPrice);
    expect(after[1].holdingPrice).toBe(second.holdingPrice);
    expect(after[2].holdingPrice).toBe(third.holdingPrice);
    expect(after[2].holdingCount).toBe(300);
  });

  it('修改买入数量时同步关联明细金额并重算余额链', () => {
    updateTradeRecord(editInput(2, { tradeCount: 200 }), { target: database });
    const linked = readTransfer(2);
    const expectedAmount = calcStockBuyAmount(12, 200, STOCK_CODE);

    expect(linked?.amount).toBe(expectedAmount);
    expect(transferCount()).toBe(3);
    const last = readTransfer(3);
    const first = readTransfer(1);
    expect(last?.balance).toBe(
      Number((-((first?.amount ?? 0) + expectedAmount + calcStockBuyAmount(14, 100, STOCK_CODE))).toFixed(2))
    );
  });

  it('修改数量只影响该笔及之后，之前的记录保持不变', () => {
    const before = readChain();
    updateTradeRecord(editInput(3, { tradeCount: 300 }), { target: database });
    const after = readChain();

    expect(after[0]).toEqual(before[0]);
    expect(after[1]).toEqual(before[1]);
    expect(after[2].holdingCount).toBe(500);
  });

  it('手工修改持仓成本后，该行写用户值且其后记录按新基准递推', () => {
    const before = readChain();
    updateTradeRecord(editInput(2, { holdingPrice: 50 }), { target: database });
    const after = readChain();

    expect(after[0]).toEqual(before[0]);
    expect(after[1].holdingPrice).toBe(50);
    // 数量链不受成本覆盖影响
    expect(after[1].holdingCount).toBe(before[1].holdingCount);
    const expectedThird = calcHoldingPrice(
      { ...after[1], holdingPrice: 50 } as never,
      'BUY',
      14,
      100,
      STOCK_CODE
    );
    expect(after[2].holdingPrice).toBe(expectedThird.holdingPrice);
  });

  it('三项均未变化时重复提交不改写任何快照', () => {
    const before = readChain();
    updateTradeRecord(editInput(2), { target: database });
    expect(readChain()).toEqual(before);
  });

  it('入参试图修改交易类型或日期时以库中原值为准', () => {
    updateTradeRecord(editInput(2, { tradeType: 'SELL', tradeDate: '2025-12-31' }), {
      target: database,
    });
    const row = database.exec('SELECT trade_type, trade_date FROM trade_record WHERE id = 2')[0].values[0];
    expect(String(row[0])).toBe('BUY');
    expect(String(row[1])).toBe('2026-01-02');
  });
});

describe('区间重放的前缀快照校验', () => {
  it('起点前一条快照不可信时退化为全量重放，清仓行归零且后续为有限值', () => {
    const code = '600036';
    const trades = [
      { id: 101, date: '2026-01-01', type: 'BUY', price: 10, count: 100 },
      { id: 102, date: '2026-01-02', type: 'SELL', price: 12, count: -100 },
      { id: 103, date: '2026-01-03', type: 'BUY', price: 8, count: 200 },
    ];
    for (const trade of trades) {
      database.run(
        `INSERT INTO trade_record (id, stock_code, stock_name, trade_date, trade_type, trade_price, trade_count, holding_count, holding_price)
         VALUES (?, ?, '清仓测试', ?, ?, ?, ?, 0, 0)`,
        [trade.id, code, trade.date, trade.type, trade.price, trade.count]
      );
    }
    // 模拟历史缺陷：清仓行被写成 -Infinity
    database.run('UPDATE trade_record SET holding_price = -9e999 WHERE id = 102');

    rebuildHoldingChain(code, { fromDate: '2026-01-03', target: database });

    const rows = database.exec(
      `SELECT holding_count, holding_price FROM trade_record WHERE stock_code = ? ORDER BY trade_date ASC`,
      [code]
    )[0].values;
    expect(Number(rows[1][0])).toBe(0);
    expect(Number(rows[1][1])).toBe(0);
    expect(Number(rows[2][0])).toBe(200);
    expect(Number.isFinite(Number(rows[2][1]))).toBe(true);
    expect(Number(rows[2][1])).toBeGreaterThan(8);
  });
});

describe('删除交易后重放持仓链与资金余额链', () => {
  it('删除中间一笔后，剩余记录与关联明细全部重算', () => {
    deleteTradeRecord(2, { target: database });

    const chain = readChain();
    expect(chain).toHaveLength(2);
    expect(chain[1].holdingCount).toBe(200);
    expect(transferCount()).toBe(2);
    expect(readTransfer(2)).toBeNull();

    const first = calcHoldingPrice(null, 'BUY', 10, 100, STOCK_CODE);
    const third = calcHoldingPrice(
      { ...chain[0], holdingCount: first.holdingCount, holdingPrice: first.holdingPrice } as never,
      'BUY', 14, 100, STOCK_CODE
    );
    expect(chain[1].holdingPrice).toBe(third.holdingPrice);

    const last = readTransfer(3);
    const firstTransfer = readTransfer(1);
    expect(last?.balance).toBe(
      Number((-((firstTransfer?.amount ?? 0) + calcStockBuyAmount(14, 100, STOCK_CODE))).toFixed(2))
    );
  });

  it('删除最后一笔后持仓快照回到该笔之前状态', () => {
    deleteTradeRecord(3, { target: database });
    const chain = readChain();
    expect(chain).toHaveLength(2);
    expect(chain[1].holdingCount).toBe(200);
    expect(transferCount()).toBe(2);
  });
});
