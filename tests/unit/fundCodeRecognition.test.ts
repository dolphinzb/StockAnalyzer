import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: () => '',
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

import { isFund } from '../../shared/utils/securities';
import { getPricePrecision } from '../../src/utils/formatPrice';
import {
  calcStockBuyAmount,
  calcStockSellAmount,
  calcHoldingPrice,
  MIN_FEE,
  TRADE_FEE_RATE,
} from '../../electron/services/tradeService';
import { validateSecurityCode } from '../../electron/services/klineDownloadService';

describe('场内基金号段识别', () => {
  it('沪市 5 开头全部识别为基金（含新增 53/55 号段）', () => {
    for (const code of ['530000', '551000', '510050', '588000', '508000', '501050']) {
      expect(isFund(code)).toBe(true);
    }
  });

  it('深市 15/16/18 识别为基金', () => {
    for (const code of ['159915', '160105', '184101']) {
      expect(isFund(code)).toBe(true);
    }
  });

  it('股票、B 股与可转债不被识别为基金', () => {
    for (const code of ['600519', '000001', '300750', '688981', '900901', '200011', '123001']) {
      expect(isFund(code)).toBe(false);
    }
  });
});

describe('新增号段的价格精度', () => {
  it('53/55 号段显示 3 位小数，股票仍为 2 位', () => {
    expect(getPricePrecision('530000')).toBe(3);
    expect(getPricePrecision('551000')).toBe(3);
    expect(getPricePrecision('510300')).toBe(3);
    expect(getPricePrecision('600519')).toBe(2);
  });
});

describe('新增号段的交易费用口径', () => {
  const price = 3.456;
  const count = 1000;
  const amount = price * count;

  it('买入免最低佣金与过户费', () => {
    const commission = Math.round(amount * TRADE_FEE_RATE * 100) / 100;
    expect(calcStockBuyAmount(price, count, '530000')).toBeCloseTo(amount + commission, 2);
    expect(calcStockBuyAmount(price, count, '530000')).toBeLessThan(
      calcStockBuyAmount(price, count, '600519')
    );
  });

  it('卖出免印花税与过户费', () => {
    const commission = Math.round(amount * TRADE_FEE_RATE * 100) / 100;
    expect(calcStockSellAmount(price, count, '551000')).toBeCloseTo(amount - commission, 2);
    expect(calcStockSellAmount(price, count, '551000')).toBeGreaterThan(
      calcStockSellAmount(price, count, '600519')
    );
  });

  it('持仓成本同样免最低佣金', () => {
    // 小额买入（3.456 × 100）：股票受 5 元最低佣金约束，基金按实际佣金 0.10 元计入
    const fund = calcHoldingPrice(null, 'BUY', price, 100, '530000');
    const stock = calcHoldingPrice(null, 'BUY', price, 100, '600519');
    expect(fund.holdingPrice).toBeCloseTo(3.457, 3);
    expect(stock.holdingPrice).toBeCloseTo(3.506, 3);
    expect(stock.holdingPrice - fund.holdingPrice).toBeGreaterThan(0);
    expect(MIN_FEE).toBe(5);
  });
});

describe('自选股下载校验', () => {
  it('新增号段的场内基金通过校验', () => {
    expect(() => validateSecurityCode('530000')).not.toThrow();
    expect(() => validateSecurityCode('551000')).not.toThrow();
    expect(() => validateSecurityCode('510300')).not.toThrow();
  });

  it('B 股与非基金代码仍被拒绝', () => {
    expect(() => validateSecurityCode('900901')).toThrow();
    expect(() => validateSecurityCode('200011')).toThrow();
  });
});
