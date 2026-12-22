import { readFileSync } from 'fs';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_INDICATORS_CONFIG } from '../../shared/types';
import {
  SCHEMAS,
  ValidationError,
  v,
  validateArgs,
  validatedHandle,
  type IpcHandler,
  type IpcLogger,
  type IpcRegister,
  type Validator,
} from '../../electron/ipcValidation';

/** 捕获注册进来的 listener，便于直接以任意入参调用 */
function capture(schema: readonly Validator[], handler: IpcHandler, logger?: IpcLogger) {
  let listener: ((event: unknown, ...args: unknown[]) => unknown) | null = null;
  const register: IpcRegister = (_channel, fn) => {
    listener = fn;
  };
  validatedHandle(register, 'demo:channel', schema, handler, logger);
  if (!listener) {
    throw new Error('register 未捕获到 listener');
  }
  return (...args: unknown[]) => (listener as (event: unknown, ...a: unknown[]) => unknown)(null, ...args);
}

describe('IPC 入参校验基础构件', () => {
  it('字符串校验覆盖类型、空值、长度与格式', () => {
    const validator = v.string('code', { minLength: 2, maxLength: 6, pattern: /^[a-z]+$/ });
    expect(validator('abc')).toBe('abc');
    expect(() => validator(123)).toThrow(ValidationError);
    expect(() => validator('')).toThrow(/不能为空/);
    expect(() => validator('a')).toThrow(/长度不能小于/);
    expect(() => validator('abcdefg')).toThrow(/长度不能大于/);
    expect(() => validator('AB1')).toThrow(/格式不合法/);
  });

  it('数字校验覆盖类型、整数、正数与范围边界', () => {
    const validator = v.number('pageSize', { integer: true, min: 1, max: 100 });
    expect(validator(1)).toBe(1);
    expect(validator(100)).toBe(100);
    expect(() => validator('20')).toThrow(ValidationError);
    expect(() => validator(Number.NaN)).toThrow(/必须是有限数字/);
    expect(() => validator(1.5)).toThrow(/必须是整数/);
    expect(() => validator(0)).toThrow(/不能小于/);
    expect(() => validator(101)).toThrow(/不能大于/);
    expect(() => v.number('amount', { positive: true })(0)).toThrow(/必须大于 0/);
  });

  it('枚举值必须在白名单内，空字符串可作为合法复权值', () => {
    expect(v.enumOf('period', ['d', 'w', 'm'])('w')).toBe('w');
    expect(() => v.enumOf('period', ['d'])('x')).toThrow(ValidationError);
    expect(v.enumOf('adjust', ['', 'qfq'])('')).toBe('');
  });

  it('日期校验同时支持 YYYY-MM-DD 与 YYYYMMDD，并拒绝不存在的日期', () => {
    expect(v.date('tradeDate')('2026-11-14')).toBe('2026-11-14');
    expect(v.date('startDate', 'YYYYMMDD')('20261114')).toBe('20261114');
    expect(() => v.date('tradeDate')('2026-02-30')).toThrow(/不是有效日期/);
    expect(() => v.date('startDate', 'YYYYMMDD')('2026-11-14')).toThrow(/格式必须为/);
  });

  it('对象按 shape 递归校验且保留未声明字段', () => {
    const validator = v.object('input', {
      id: v.number('input.id', { integer: true, min: 1 }),
      type: v.enumOf('input.type', ['BUY', 'SELL']),
    });
    expect(validator({ id: 3, type: 'BUY', legacy: true })).toEqual({ id: 3, type: 'BUY', legacy: true });
    expect(() => validator({ id: 0, type: 'BUY' })).toThrow(/input.id/);
    expect(() => validator(null)).toThrow(/必须是对象/);
  });

  it('数组逐项校验并限制长度', () => {
    const validator = v.arrayOf('codes', v.string('codes[]', { minLength: 1 }), { minLength: 1, maxLength: 2 });
    expect(validator(['000001', '600519'])).toEqual(['000001', '600519']);
    expect(() => validator([])).toThrow(/至少需要/);
    expect(() => validator(['a', 'b', 'c'])).toThrow(/最多允许/);
    expect(() => validator('000001')).toThrow(/必须是数组/);
  });

  it('optional 缺省返回 fallback，validateArgs 按位置映射参数', () => {
    const schema: Validator[] = [
      v.string('code'),
      v.optional(v.number('page', { integer: true, min: 1 }), 1),
    ];
    expect(validateArgs('demo', schema, ['000001'])).toEqual(['000001', 1]);
    expect(validateArgs('demo', schema, ['000001', 3])).toEqual(['000001', 3]);
  });
});

describe('validatedHandle 包装器', () => {
  it('合法入参原样交给业务 handler', () => {
    const handler = vi.fn((_event: unknown, code: string, count: number) => `${code}:${count}`);
    const invoke = capture([v.string('code'), v.number('count')], handler as IpcHandler);
    expect(invoke('000001', 10)).toBe('000001:10');
    expect(handler).toHaveBeenCalledOnce();
  });

  it('非法入参返回统一错误结构，且不执行业务逻辑', () => {
    const handler = vi.fn(() => 'should-not-run');
    const warn = vi.fn();
    const invoke = capture([v.number('count', { integer: true, min: 1 })], handler as IpcHandler, { warn });

    const result = invoke('not-a-number') as Record<string, unknown>;
    expect(result).toEqual({
      success: false,
      code: 'INVALID_INPUT',
      channel: 'demo:channel',
      field: 'count',
      message: expect.stringContaining('count'),
    });
    expect(handler).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[IPC] 参数校验失败', {
      channel: 'demo:channel',
      field: 'count',
      code: 'INVALID_INPUT',
    });
    // 日志只记录通道与字段，不得包含原始参数值
    expect(JSON.stringify(warn.mock.calls)).not.toContain('not-a-number');
  });

  it('业务异常继续上抛，不被包装成参数校验错误', () => {
    const handler = () => {
      throw new Error('business failed');
    };
    const invoke = capture([v.string('code')], handler);
    expect(() => invoke('000001')).toThrow('business failed');
  });
});

describe('关键通道 schema', () => {
  it('config:set 拒绝缺字段与非法时段', () => {
    const valid = {
      trading: { morningStart: '09:30', morningEnd: '11:30', afternoonStart: '13:00', afternoonEnd: '15:00' },
      polling: { interval: 1 },
      api: { provider: 'sina', url: 'https://hq.sinajs.cn/list=' },
      indicators: DEFAULT_INDICATORS_CONFIG,
    };
    expect(() => validateArgs('config:set', SCHEMAS.configSet, [valid])).not.toThrow();
    expect(() => validateArgs('config:set', SCHEMAS.configSet, [{ polling: { interval: 1 } }])).toThrow(/config.trading/);
    expect(() => validateArgs('config:set', SCHEMAS.configSet, [{ ...valid, polling: { interval: 'fast' } }])).toThrow(/config.polling.interval/);
  });

  it('config:set 允许空地址（由服务端派生），但仍拒绝非法 provider', () => {
    const valid = {
      trading: { morningStart: '09:30', morningEnd: '11:30', afternoonStart: '13:00', afternoonEnd: '15:00' },
      polling: { interval: 1 },
      api: { provider: 'sina', url: '' },
      indicators: DEFAULT_INDICATORS_CONFIG,
    };
    expect(() => validateArgs('config:set', SCHEMAS.configSet, [valid])).not.toThrow();
    expect(() => validateArgs('config:set', SCHEMAS.configSet, [
      { ...valid, api: { provider: 'binance', url: '' } },
    ])).toThrow(/config.api.provider/);
  });

  it('config:set 校验 MA 配置：天数范围、重复、颜色与条数', () => {
    const valid = {
      trading: { morningStart: '09:30', morningEnd: '11:30', afternoonStart: '13:00', afternoonEnd: '15:00' },
      polling: { interval: 1 },
      api: { provider: 'sina', url: '' },
      indicators: DEFAULT_INDICATORS_CONFIG,
    };
    const withMa = (lines: unknown) => ({
      ...valid,
      indicators: { ...DEFAULT_INDICATORS_CONFIG, ma: { lines } },
    });
    expect(() => validateArgs('config:set', SCHEMAS.configSet, [valid])).not.toThrow();
    expect(() => validateArgs('config:set', SCHEMAS.configSet, [withMa([{ period: 1, color: '#ffffff', visible: true }])])).toThrow(/config\.indicators\.ma\.lines\[\]\.period/);
    expect(() => validateArgs('config:set', SCHEMAS.configSet, [withMa([
      { period: 5, color: '#ffffff', visible: true },
      { period: 5, color: '#000000', visible: true },
    ])])).toThrow(/config\.indicators\.ma\.lines: 天数不可重复/);
    expect(() => validateArgs('config:set', SCHEMAS.configSet, [withMa([{ period: 5, color: 'red', visible: true }])])).toThrow(/config\.indicators\.ma\.lines\[\]\.color/);
    expect(() => validateArgs('config:set', SCHEMAS.configSet, [withMa(Array.from({ length: 9 }, (_, i) => ({ period: i + 2, color: '#ffffff', visible: true })))])).toThrow(/config\.indicators\.ma\.lines: 最多允许 8 项/);
  });

  it('config:set 校验指标参数：MACD 快慢顺序、RSI 重复周期、副图上限', () => {
    const valid = {
      trading: { morningStart: '09:30', morningEnd: '11:30', afternoonStart: '13:00', afternoonEnd: '15:00' },
      polling: { interval: 1 },
      api: { provider: 'sina', url: '' },
      indicators: DEFAULT_INDICATORS_CONFIG,
    };
    const withIndicators = (patch: Record<string, unknown>) => ({
      ...valid,
      indicators: { ...DEFAULT_INDICATORS_CONFIG, ...patch },
    });

    expect(() => validateArgs('config:set', SCHEMAS.configSet, [
      withIndicators({ macd: { ...DEFAULT_INDICATORS_CONFIG.macd, fast: 30, slow: 20 } }),
    ])).toThrow(/config\.indicators\.macd\.fast: 必须小于 slow/);

    expect(() => validateArgs('config:set', SCHEMAS.configSet, [
      withIndicators({ rsi: { periods: [12, 12], colors: ['#ffffff', '#000000'] } }),
    ])).toThrow(/config\.indicators\.rsi\.periods: 周期不可重复/);

    expect(() => validateArgs('config:set', SCHEMAS.configSet, [
      withIndicators({ rsi: { periods: [6, 12], colors: ['#ffffff'] } }),
    ])).toThrow(/config\.indicators\.rsi\.colors: 颜色数量必须与周期数量一致/);

    expect(() => validateArgs('config:set', SCHEMAS.configSet, [
      withIndicators({ subPanes: ['macd', 'kdj', 'rsi'] }),
    ])).toThrow(/config\.indicators\.subPanes: 最多允许 2 项/);

    expect(() => validateArgs('config:set', SCHEMAS.configSet, [
      withIndicators({ subPanes: ['macd', 'macd'] }),
    ])).toThrow(/config\.indicators\.subPanes: 副图不可重复/);
  });

  it('position:get-records 拒绝负数 pageSize 并给缺省值', () => {
    expect(validateArgs('position:get-records', SCHEMAS.positionGetRecords, ['000001'])).toEqual(['000001', 1, 20]);
    expect(() => validateArgs('position:get-records', SCHEMAS.positionGetRecords, ['000001', 1, -1])).toThrow(/pageSize/);
    expect(() => validateArgs('position:get-records', SCHEMAS.positionGetRecords, ['000001', 1, '20'])).toThrow(/pageSize/);
  });

  it('watchlist:add 拒绝空代码与非法字符', () => {
    const valid = { stockCode: '600519', stockName: '贵州茅台', buyThreshold: 10, sellThreshold: 20 };
    expect(() => validateArgs('watchlist:add', SCHEMAS.watchlistAdd, [valid])).not.toThrow();
    expect(() => validateArgs('watchlist:add', SCHEMAS.watchlistAdd, [{ ...valid, stockCode: '' }])).toThrow(/input.stockCode/);
    expect(() => validateArgs('watchlist:add', SCHEMAS.watchlistAdd, [{ ...valid, stockCode: 'sh 600519' }])).toThrow(/格式不合法/);
  });

  it('watchlist:add 接受缺省或 null 阈值并拒绝非正数', () => {
    const base = { stockCode: '600519', stockName: '贵州茅台' };
    expect(() => validateArgs('watchlist:add', SCHEMAS.watchlistAdd, [base])).not.toThrow();
    expect(() =>
      validateArgs('watchlist:add', SCHEMAS.watchlistAdd, [
        { ...base, buyThreshold: null, sellThreshold: null },
      ])
    ).not.toThrow();
    expect(() =>
      validateArgs('watchlist:add', SCHEMAS.watchlistAdd, [{ ...base, buyThreshold: 0 }])
    ).toThrow(/input.buyThreshold/);
    expect(() =>
      validateArgs('watchlist:add', SCHEMAS.watchlistAdd, [{ ...base, sellThreshold: -1 }])
    ).toThrow(/input.sellThreshold/);
  });

  it('watchlist:update 校验 id、可空阈值与 monitorEnabled 并保留显式 null', () => {
    expect(validateArgs('watchlist:update', SCHEMAS.watchlistUpdate, [
      1,
      { buyThreshold: null, sellThreshold: null },
    ])).toEqual([1, { buyThreshold: null, sellThreshold: null }]);
    expect(validateArgs('watchlist:update', SCHEMAS.watchlistUpdate, [
      2,
      { buyThreshold: 10, sellThreshold: 20, monitorEnabled: true },
    ])).toEqual([2, { buyThreshold: 10, sellThreshold: 20, monitorEnabled: true }]);

    expect(() =>
      validateArgs('watchlist:update', SCHEMAS.watchlistUpdate, [0, {}])
    ).toThrow(/^id/);
    expect(() =>
      validateArgs('watchlist:update', SCHEMAS.watchlistUpdate, [1, { buyThreshold: '10' }])
    ).toThrow(/updates\.buyThreshold/);
    expect(() =>
      validateArgs('watchlist:update', SCHEMAS.watchlistUpdate, [1, { monitorEnabled: 'yes' }])
    ).toThrow(/updates\.monitorEnabled/);
  });

  it('optionalNullable 保留 undefined 与 null，仅对其它值走内层校验', () => {
    const validator = v.optionalNullable(v.number('amount', { positive: true }));
    expect(validator(undefined)).toBeUndefined();
    expect(validator(null)).toBeNull();
    expect(validator(3)).toBe(3);
    expect(() => validator(0)).toThrow(/amount/);
    expect(() => validator('3')).toThrow(/amount/);
  });
});

describe('证券名录查询入参校验', () => {
  it('缺省参数补齐默认值', () => {
    const [query] = validateArgs('market:securities:list', SCHEMAS.marketSecuritiesList, [{}]);

    expect(query).toEqual({
      keyword: '',
      type: 'ALL',
      exchange: 'ALL',
      status: 'active',
      page: 1,
      pageSize: 50,
    });
  });

  it('接受空白关键字与合法筛选组合', () => {
    const [query] = validateArgs('market:securities:list', SCHEMAS.marketSecuritiesList, [
      { keyword: '   ', type: 'FUND', exchange: 'SZ', status: 'all', page: 2, pageSize: 100 },
    ]);

    expect(query).toMatchObject({
      type: 'FUND',
      exchange: 'SZ',
      status: 'all',
      page: 2,
      pageSize: 100,
    });
  });

  it('接受合法类型枚举并拒绝非法类型', () => {
    for (const type of ['ALL', 'STOCK', 'FUND']) {
      expect(() =>
        validateArgs('market:securities:list', SCHEMAS.marketSecuritiesList, [{ type }])
      ).not.toThrow();
    }
    expect(() =>
      validateArgs('market:securities:list', SCHEMAS.marketSecuritiesList, [{ type: 'BOND' }])
    ).toThrow(/query\.type/);
  });

  it('拒绝超出上限的 pageSize、非法交易所与非整数页码', () => {
    expect(() => validateArgs('market:securities:list', SCHEMAS.marketSecuritiesList, [
      { pageSize: 500 },
    ])).toThrow(/pageSize/);
    expect(() => validateArgs('market:securities:list', SCHEMAS.marketSecuritiesList, [
      { exchange: 'HK' },
    ])).toThrow(/query.exchange/);
    expect(() => validateArgs('market:securities:list', SCHEMAS.marketSecuritiesList, [
      { page: 1.5 },
    ])).toThrow(/必须是整数/);
  });
});

describe('全市场 K 线查询入参校验', () => {
  it('接受合法股票代码、周期与复权类型', () => {
    const [query] = validateArgs('market:kline:query', SCHEMAS.marketKlineQuery, [
      { stockCode: '600519', period: 'w', adjust: 'hfq' },
    ]);

    expect(query).toEqual({ stockCode: '600519', period: 'w', adjust: 'hfq' });
  });

  it('拒绝非法周期与复权类型', () => {
    expect(() => validateArgs('market:kline:query', SCHEMAS.marketKlineQuery, [
      { stockCode: '600519', period: 'y', adjust: 'qfq' },
    ])).toThrow(/query.period/);
    expect(() => validateArgs('market:kline:query', SCHEMAS.marketKlineQuery, [
      { stockCode: '600519', period: 'd', adjust: 'none' },
    ])).not.toThrow();
    expect(() => validateArgs('market:kline:query', SCHEMAS.marketKlineQuery, [
      { stockCode: '600519', period: 'd', adjust: 'invalid' },
    ])).toThrow(/query.adjust/);
  });

  it('拒绝空股票代码', () => {
    expect(() => validateArgs('market:kline:query', SCHEMAS.marketKlineQuery, [
      { stockCode: '', period: 'd', adjust: 'qfq' },
    ])).toThrow(/query.stockCode/);
  });
});

describe('K 线区间更新入参校验', () => {
  const base = { scope: 'market', startDate: '2024-01-01', endDate: '2024-01-31' };

  it('缺省 universe 补 active', () => {
    const [request] = validateArgs('market:kline:update', SCHEMAS.marketKlineUpdate, [
      base,
    ]) as [{ universe: string }];
    expect(request.universe).toBe('active');
  });

  it('接受 delisted 与 active', () => {
    for (const universe of ['active', 'delisted']) {
      const [request] = validateArgs('market:kline:update', SCHEMAS.marketKlineUpdate, [
        { ...base, universe },
      ]) as [{ universe: string }];
      expect(request.universe).toBe(universe);
    }
  });

  it('拒绝非法 universe', () => {
    expect(() =>
      validateArgs('market:kline:update', SCHEMAS.marketKlineUpdate, [
        { ...base, universe: 'all' },
      ])
    ).toThrow(/request\.universe/);
  });

  it('单只范围仍要求 stockCode', () => {
    expect(() =>
      validateArgs('market:kline:update', SCHEMAS.marketKlineUpdate, [
        { ...base, scope: 'stock' },
      ])
    ).toThrow(/request\.stockCode/);
  });
});

describe('行业同步入参校验', () => {
  it('缺省字段回落到默认值', () => {
    const [checked] = validateArgs('market:industry:sync', SCHEMAS.marketIndustrySync, [
      {},
    ]) as [Record<string, unknown>];
    expect(checked.mode).toBe('missing');
    expect(checked.forceRetryFailed).toBe(false);
    expect(checked.rps).toBeUndefined();
  });

  it('拒绝未知同步模式', () => {
    expect(() =>
      validateArgs('market:industry:sync', SCHEMAS.marketIndustrySync, [{ mode: 'fast' }])
    ).toThrow(/request.mode/);
  });

  it('拒绝超出上限的请求速率', () => {
    expect(() =>
      validateArgs('market:industry:sync', SCHEMAS.marketIndustrySync, [{ rps: 100 }])
    ).toThrow(/request.rps/);
  });

  it('拒绝非布尔的失败重试开关', () => {
    expect(() =>
      validateArgs('market:industry:sync', SCHEMAS.marketIndustrySync, [
        { forceRetryFailed: 'yes' },
      ])
    ).toThrow(/request.forceRetryFailed/);
  });
});

describe('形态相似性检索入参校验', () => {
  it('缺省字段回落到默认值', () => {
    const [request] = validateArgs(
      'analysis:pattern-similarity:run',
      SCHEMAS.analysisPatternSimilarityRun,
      [{ stockCode: '600519' }]
    ) as [Record<string, unknown>];

    expect(request.windowLength).toBe(20);
    expect(request.scope).toBe('market');
    expect(request.minShapeSimilarity).toBe(0.9);
    // 默认不截断（0 = 全部）
    expect(request.topK).toBe(0);
    expect(request.horizons).toEqual([1, 3, 5, 10, 20]);
    expect(request.includeInactive).toBe(true);
    expect(request.industryMatchLevel).toBe('primary');
  });

  it('拒绝非 6 位数字代码与非法行业判定级别', () => {
    expect(() =>
      validateArgs('analysis:pattern-similarity:run', SCHEMAS.analysisPatternSimilarityRun, [
        { stockCode: '60051' },
      ])
    ).toThrow(/request.stockCode/);
    expect(() =>
      validateArgs('analysis:pattern-similarity:run', SCHEMAS.analysisPatternSimilarityRun, [
        { stockCode: '600519', industryMatchLevel: 'industry' },
      ])
    ).toThrow(/request.industryMatchLevel/);
  });

  it('拒绝越界的门槛、条数与周期', () => {
    expect(() =>
      validateArgs('analysis:pattern-similarity:run', SCHEMAS.analysisPatternSimilarityRun, [
        { stockCode: '600519', minShapeSimilarity: 1.2 },
      ])
    ).toThrow(/request.minShapeSimilarity/);
    expect(() =>
      validateArgs('analysis:pattern-similarity:run', SCHEMAS.analysisPatternSimilarityRun, [
        { stockCode: '600519', topK: -1 },
      ])
    ).toThrow(/request.topK/);
    expect(() =>
      validateArgs('analysis:pattern-similarity:run', SCHEMAS.analysisPatternSimilarityRun, [
        { stockCode: '600519', horizons: [0] },
      ])
    ).toThrow(/request.horizons/);
  });

  it('取消通道要求非空 requestId', () => {
    expect(() =>
      validateArgs('analysis:pattern-similarity:cancel', SCHEMAS.analysisPatternSimilarityCancel, [''])
    ).toThrow(/requestId/);
    expect(() =>
      validateArgs('analysis:pattern-similarity:cancel', SCHEMAS.analysisPatternSimilarityCancel, [
        'ps-abc123',
      ])
    ).not.toThrow();
  });
});

describe('校验器职责边界', () => {
  it('不引入任何数据源端点常量或端点查询函数', () => {
    const source = readFileSync(new URL('../../electron/ipcValidation.ts', import.meta.url), 'utf8');

    // 端点派生属于配置归一化层（normalizeApiConfig）的职责，校验器必须保持纯结构校验
    for (const token of ['hq.sinajs.cn', 'push2.eastmoney.com', 'web.sqt.gtimg.cn', 'getQuoteEndpoint']) {
      expect(source).not.toContain(token);
    }
  });
});
