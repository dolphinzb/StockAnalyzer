/**
 * 主进程 IPC 入参运行时校验
 *
 * 本模块刻意不依赖 electron / electron-log：全部导出都是纯函数或可注入依赖的包装器，
 * 便于在 vitest 的 node 环境里直接做契约测试。TypeScript 类型只在编译期有效，
 * 渲染进程传来的值必须在主进程入口处重新校验。
 */

import type {
  BollConfig,
  IndicatorsConfig,
  IpcValidationErrorResult,
  KdjConfig,
  MacdConfig,
  MaConfig,
  MaLineConfig,
  MarketKlineUpdateRequest,
  MarketKlineUpdateScope,
  MarketKlineUpdateUniverse,
  RsiConfig,
  SubIndicatorType,
} from '../shared/types';

export interface IpcLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

/** 参数校验失败，携带失败字段名，便于统一错误结构与日志定位 */
export class ValidationError extends Error {
  constructor(
    public readonly field: string,
    message: string
  ) {
    super(message);
    this.name = 'ValidationError';
  }
}

export type Validator<T = unknown> = (value: unknown) => T;
export type IpcRegister = (
  channel: string,
  listener: (event: unknown, ...args: unknown[]) => unknown
) => void;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- 各通道参数形态不同，包装层只能透传后由 handler 自行声明类型
export type IpcHandler = (event: unknown, ...args: any[]) => unknown;

function fail(field: string, reason: string): never {
  throw new ValidationError(field, `${field}: ${reason}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface StringOptions {
  minLength?: number;
  maxLength?: number;
  pattern?: RegExp;
  allowEmpty?: boolean;
}

export interface NumberOptions {
  min?: number;
  max?: number;
  integer?: boolean;
  positive?: boolean;
}

export interface ArrayOptions {
  minLength?: number;
  maxLength?: number;
}

export const v = {
  string: (field: string, opts: StringOptions = {}): Validator<string> => (value) => {
    if (typeof value !== 'string') {
      fail(field, '必须是字符串');
    }
    const text = value as string;
    if (!opts.allowEmpty && text.trim().length === 0) {
      fail(field, '不能为空');
    }
    if (opts.minLength !== undefined && text.length < opts.minLength) {
      fail(field, `长度不能小于 ${opts.minLength}`);
    }
    if (opts.maxLength !== undefined && text.length > opts.maxLength) {
      fail(field, `长度不能大于 ${opts.maxLength}`);
    }
    if (opts.pattern && !opts.pattern.test(text)) {
      fail(field, '格式不合法');
    }
    return text;
  },

  number: (field: string, opts: NumberOptions = {}): Validator<number> => (value) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      fail(field, '必须是有限数字');
    }
    const num = value as number;
    if (opts.integer && !Number.isInteger(num)) {
      fail(field, '必须是整数');
    }
    if (opts.positive && num <= 0) {
      fail(field, '必须大于 0');
    }
    if (opts.min !== undefined && num < opts.min) {
      fail(field, `不能小于 ${opts.min}`);
    }
    if (opts.max !== undefined && num > opts.max) {
      fail(field, `不能大于 ${opts.max}`);
    }
    return num;
  },

  boolean: (field: string): Validator<boolean> => (value) => {
    if (typeof value !== 'boolean') {
      fail(field, '必须是布尔值');
    }
    return value as boolean;
  },

  enumOf: (field: string, allowed: readonly string[]): Validator<string> => (value) => {
    if (typeof value !== 'string' || !allowed.includes(value)) {
      fail(field, `必须是 ${allowed.map(item => item === '' ? '""' : item).join(' / ')} 之一`);
    }
    return value as string;
  },

  /** 日期格式校验：默认 YYYY-MM-DD，K线入参用 YYYYMMDD */
  date: (field: string, format: 'YYYY-MM-DD' | 'YYYYMMDD' = 'YYYY-MM-DD'): Validator<string> => (value) => {
    if (typeof value !== 'string') {
      fail(field, '必须是日期字符串');
    }
    const text = value as string;
    const pattern = format === 'YYYYMMDD' ? /^\d{8}$/ : /^\d{4}-\d{2}-\d{2}$/;
    if (!pattern.test(text)) {
      fail(field, `格式必须为 ${format}`);
    }
    const iso = format === 'YYYYMMDD'
      ? `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`
      : text;
    const parsed = new Date(`${iso}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) {
      fail(field, '不是有效日期');
    }
    return text;
  },

  /** 对象按 shape 逐字段校验；未列出的字段原样保留，避免破坏既有调用 */
  object: (field: string, shape: Record<string, Validator>): Validator<Record<string, unknown>> => (value) => {
    if (!isPlainObject(value)) {
      fail(field, '必须是对象');
    }
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = { ...source };
    for (const [key, validator] of Object.entries(shape)) {
      result[key] = validator(source[key]);
    }
    return result;
  },

  arrayOf: (field: string, item: Validator, opts: ArrayOptions = {}): Validator<unknown[]> => (value) => {
    if (!Array.isArray(value)) {
      fail(field, '必须是数组');
    }
    const list = value as unknown[];
    if (opts.minLength !== undefined && list.length < opts.minLength) {
      fail(field, `至少需要 ${opts.minLength} 项`);
    }
    if (opts.maxLength !== undefined && list.length > opts.maxLength) {
      fail(field, `最多允许 ${opts.maxLength} 项`);
    }
    return list.map(entry => item(entry));
  },

  /** 允许缺省；缺省时返回 fallback，不做额外校验 */
  optional: <T>(inner: Validator<T>, fallback: T | undefined): Validator<T | undefined> => (value) =>
    value === undefined || value === null ? fallback : inner(value),

  /** 可缺省但保留 null 语义：undefined / null 原样透传，其余交给内层校验 */
  optionalNullable: <T>(inner: Validator<T>): Validator<T | null | undefined> => (value) => {
    if (value === undefined || value === null) {
      return value;
    }
    return inner(value);
  },

  /** 不校验具体类型，仅用于既有 UI 可能传多种形态的可选字段 */
  unknown: (): Validator<unknown> => (value) => value,
};

/** 校验参数列表，返回归一化后的参数；失败抛 ValidationError */
export function validateArgs(
  channel: string,
  schema: readonly Validator[],
  args: readonly unknown[]
): unknown[] {
  void channel;
  return schema.map((validator, index) => validator(args[index]));
}

/** 统一的结构化校验错误，日志只记录通道与字段、不记录原始参数值 */
export function toIpcError(channel: string, error: ValidationError): IpcValidationErrorResult {
  return {
    success: false,
    code: 'INVALID_INPUT',
    channel,
    field: error.field,
    message: error.message,
  };
}

/**
 * 包装 ipcMain.handle：先校验再执行业务逻辑。
 * register 由调用方注入，使本模块在测试环境无需 electron 运行时。
 */
export function validatedHandle(
  register: IpcRegister,
  channel: string,
  schema: readonly Validator[],
  handler: IpcHandler,
  logger: IpcLogger = console
): void {
  register(channel, (event: unknown, ...args: unknown[]) => {
    let validated: unknown[];
    try {
      validated = validateArgs(channel, schema, args);
    } catch (error) {
      if (error instanceof ValidationError) {
        logger.warn('[IPC] 参数校验失败', { channel, field: error.field, code: 'INVALID_INPUT' });
        return toIpcError(channel, error);
      }
      throw error;
    }
    return handler(event, ...validated);
  });
}

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const TRADE_TYPES = ['BUY', 'SELL', 'DIVIDEND'] as const;
const TRANSFER_TYPES = ['IN', 'OUT', 'DIVIDEND', 'DIVIDEND_TAX', 'STOCK_BUY', 'STOCK_SELL', 'INTEREST'] as const;
const API_PROVIDERS = ['sina', 'eastmoney', 'tencent'] as const;

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const SUB_INDICATOR_TYPES = ['macd', 'kdj', 'rsi'] as const;

/** 单条 MA 线条：天数 2..250 的整数、6 位十六进制颜色、布尔可见性 */
const maLineValidator = v.object('config.indicators.ma.lines[]', {
  period: v.number('config.indicators.ma.lines[].period', { integer: true, min: 2, max: 250 }),
  color: v.string('config.indicators.ma.lines[].color', { pattern: HEX_COLOR_PATTERN }),
  visible: v.boolean('config.indicators.ma.lines[].visible'),
});

/** MA 线条数组：结构/条数校验之外，额外保证天数不重复 */
const validateMaConfig: Validator<MaLineConfig[]> = (value) => {
  const lines = v.arrayOf('config.indicators.ma.lines', maLineValidator, { minLength: 1, maxLength: 8 })(value) as MaLineConfig[];
  const periods = new Set<number>();
  for (const line of lines) {
    if (periods.has(line.period)) {
      fail('config.indicators.ma.lines', '天数不可重复');
    }
    periods.add(line.period);
  }
  return lines;
};

const maConfigValidator: Validator<MaConfig> = (value) => {
  const parsed = v.object('config.indicators.ma', {
    lines: validateMaConfig,
  })(value);
  return { lines: parsed.lines as MaLineConfig[] };
};

const bollConfigValidator: Validator<BollConfig> = (value) => {
  const parsed = v.object('config.indicators.boll', {
    visible: v.boolean('config.indicators.boll.visible'),
    period: v.number('config.indicators.boll.period', { integer: true, min: 2, max: 250 }),
    multiplier: v.number('config.indicators.boll.multiplier', { min: 0.1, max: 5 }),
    colors: v.object('config.indicators.boll.colors', {
      mid: v.string('config.indicators.boll.colors.mid', { pattern: HEX_COLOR_PATTERN }),
      band: v.string('config.indicators.boll.colors.band', { pattern: HEX_COLOR_PATTERN }),
    }),
  })(value);
  return {
    visible: parsed.visible as boolean,
    period: parsed.period as number,
    multiplier: parsed.multiplier as number,
    colors: parsed.colors as BollConfig['colors'],
  };
};

const macdConfigValidator: Validator<MacdConfig> = (value) => {
  const parsed = v.object('config.indicators.macd', {
    fast: v.number('config.indicators.macd.fast', { integer: true, min: 2, max: 200 }),
    slow: v.number('config.indicators.macd.slow', { integer: true, min: 3, max: 300 }),
    signal: v.number('config.indicators.macd.signal', { integer: true, min: 2, max: 100 }),
    colors: v.object('config.indicators.macd.colors', {
      dif: v.string('config.indicators.macd.colors.dif', { pattern: HEX_COLOR_PATTERN }),
      dea: v.string('config.indicators.macd.colors.dea', { pattern: HEX_COLOR_PATTERN }),
      histUp: v.string('config.indicators.macd.colors.histUp', { pattern: HEX_COLOR_PATTERN }),
      histDown: v.string('config.indicators.macd.colors.histDown', { pattern: HEX_COLOR_PATTERN }),
    }),
  })(value);

  const fast = parsed.fast as number;
  const slow = parsed.slow as number;
  if (fast >= slow) {
    fail('config.indicators.macd.fast', '必须小于 slow');
  }
  return {
    fast,
    slow,
    signal: parsed.signal as number,
    colors: parsed.colors as MacdConfig['colors'],
  };
};

const kdjConfigValidator: Validator<KdjConfig> = (value) => {
  const parsed = v.object('config.indicators.kdj', {
    period: v.number('config.indicators.kdj.period', { integer: true, min: 2, max: 200 }),
    kPeriod: v.number('config.indicators.kdj.kPeriod', { integer: true, min: 2, max: 100 }),
    dPeriod: v.number('config.indicators.kdj.dPeriod', { integer: true, min: 2, max: 100 }),
    colors: v.object('config.indicators.kdj.colors', {
      k: v.string('config.indicators.kdj.colors.k', { pattern: HEX_COLOR_PATTERN }),
      d: v.string('config.indicators.kdj.colors.d', { pattern: HEX_COLOR_PATTERN }),
      j: v.string('config.indicators.kdj.colors.j', { pattern: HEX_COLOR_PATTERN }),
    }),
  })(value);
  return {
    period: parsed.period as number,
    kPeriod: parsed.kPeriod as number,
    dPeriod: parsed.dPeriod as number,
    colors: parsed.colors as KdjConfig['colors'],
  };
};

const rsiConfigValidator: Validator<RsiConfig> = (value) => {
  const parsed = v.object('config.indicators.rsi', {
    periods: v.arrayOf(
      'config.indicators.rsi.periods',
      v.number('config.indicators.rsi.periods[]', { integer: true, min: 2, max: 250 }),
      { minLength: 1, maxLength: 3 },
    ),
    colors: v.arrayOf(
      'config.indicators.rsi.colors',
      v.string('config.indicators.rsi.colors[]', { pattern: HEX_COLOR_PATTERN }),
      { minLength: 1, maxLength: 3 },
    ),
  })(value);

  const periods = parsed.periods as number[];
  const colors = parsed.colors as string[];
  if (new Set(periods).size !== periods.length) {
    fail('config.indicators.rsi.periods', '周期不可重复');
  }
  if (colors.length !== periods.length) {
    fail('config.indicators.rsi.colors', '颜色数量必须与周期数量一致');
  }
  return { periods, colors };
};

const subPanesValidator: Validator<SubIndicatorType[]> = (value) => {
  const panes = v.arrayOf(
    'config.indicators.subPanes',
    v.enumOf('config.indicators.subPanes[]', SUB_INDICATOR_TYPES),
    { maxLength: 2 },
  )(value) as SubIndicatorType[];
  if (new Set(panes).size !== panes.length) {
    fail('config.indicators.subPanes', '副图不可重复');
  }
  return panes;
};

const indicatorsConfigValidator: Validator<IndicatorsConfig> = (value) => {
  const parsed = v.object('config.indicators', {
    ma: maConfigValidator,
    boll: bollConfigValidator,
    macd: macdConfigValidator,
    kdj: kdjConfigValidator,
    rsi: rsiConfigValidator,
    subPanes: subPanesValidator,
    version: v.number('config.indicators.version', { integer: true, min: 1, max: 1 }),
  })(value);

  return {
    ma: parsed.ma as MaConfig,
    boll: parsed.boll as BollConfig,
    macd: parsed.macd as MacdConfig,
    kdj: parsed.kdj as KdjConfig,
    rsi: parsed.rsi as RsiConfig,
    subPanes: parsed.subPanes as SubIndicatorType[],
    version: 1,
  };
};

const appConfigValidator = v.object('config', {
  trading: v.object('config.trading', {
    morningStart: v.string('config.trading.morningStart', { pattern: TIME_PATTERN }),
    morningEnd: v.string('config.trading.morningEnd', { pattern: TIME_PATTERN }),
    afternoonStart: v.string('config.trading.afternoonStart', { pattern: TIME_PATTERN }),
    afternoonEnd: v.string('config.trading.afternoonEnd', { pattern: TIME_PATTERN }),
  }),
  polling: v.object('config.polling', {
    interval: v.number('config.polling.interval', { min: 0.1, max: 3600 }),
  }),
  api: v.object('config.api', {
    provider: v.enumOf('config.api.provider', API_PROVIDERS),
    // 该值由主进程按 provider 派生、不参与落盘，故允许空串（仅结构兼容）
    url: v.string('config.api.url', { allowEmpty: true }),
  }),
  indicators: indicatorsConfigValidator,
});

/** K 线区间更新入参：scope 决定 stockCode 是否必填，universe 决定全市场范围，并校验日期先后 */
const marketKlineUpdateValidator: Validator<MarketKlineUpdateRequest> = (value) => {
  const parsed = v.object('request', {
    scope: v.enumOf('request.scope', ['market', 'stock']),
    stockCode: v.optional(
      v.string('request.stockCode', { minLength: 1, maxLength: 32, pattern: /^[a-zA-Z0-9]+$/ }),
      undefined
    ),
    universe: v.optional(
      v.enumOf('request.universe', ['active', 'delisted']),
      'active' as MarketKlineUpdateUniverse
    ),
    startDate: v.date('request.startDate'),
    endDate: v.date('request.endDate'),
  })(value) as {
    scope: MarketKlineUpdateScope;
    stockCode?: string;
    universe: MarketKlineUpdateUniverse;
    startDate: string;
    endDate: string;
  };

  if (parsed.scope === 'stock' && !parsed.stockCode) {
    fail('request.stockCode', '单只证券更新必须指定证券代码');
  }
  if (parsed.startDate > parsed.endDate) {
    fail('request.endDate', '截止日期不能早于起始日期');
  }
  return parsed as MarketKlineUpdateRequest;
};

const tradeInputShape: Record<string, Validator> = {
  stockCode: v.string('input.stockCode', { minLength: 1, maxLength: 32 }),
  stockName: v.string('input.stockName', { minLength: 1, maxLength: 64 }),
  tradeType: v.enumOf('input.tradeType', TRADE_TYPES),
  tradeDate: v.date('input.tradeDate'),
  tradePrice: v.number('input.tradePrice', { min: 0 }),
  tradeCount: v.number('input.tradeCount'),
};

/** 各通道的入参 schema，顺序与 ipcRenderer.invoke 的参数顺序一致 */
export const SCHEMAS = {
  configSet: [appConfigValidator],
  positionGetRecords: [
    v.string('stockCode', { minLength: 1, maxLength: 32 }),
    v.optional(v.number('page', { integer: true, min: 1 }), 1),
    v.optional(v.number('pageSize', { integer: true, min: 1, max: 100 }), 20),
  ],
  positionAddRecord: [v.object('input', tradeInputShape)],
  positionUpdateRecord: [
    v.object('input', {
      ...tradeInputShape,
      id: v.number('input.id', { integer: true, min: 1 }),
      holdingPrice: v.optional(v.number('input.holdingPrice', { positive: true }), undefined),
    }),
  ],
  positionDeleteRecord: [v.number('id', { integer: true, min: 1 })],
  getTransferRecords: [
    v.optional(v.number('limit', { integer: true, min: 1, max: 100 }), 20),
    v.optional(v.number('offset', { integer: true, min: 0 }), 0),
    v.optional(v.arrayOf('types', v.enumOf('types[]', TRANSFER_TYPES)), undefined),
  ],
  addTransferRecord: [
    v.object('record', {
      transferDate: v.date('record.transferDate'),
      amount: v.number('record.amount', { positive: true }),
      type: v.enumOf('record.type', TRANSFER_TYPES),
      tradeRecordId: v.optional(v.number('record.tradeRecordId', { integer: true, min: 1 }), null),
    }),
  ],
  updateTransferRecord: [
    v.number('id', { integer: true, min: 1 }),
    v.object('data', {
      transferDate: v.optional(v.date('data.transferDate'), undefined),
      amount: v.optional(v.number('data.amount', { positive: true }), undefined),
      type: v.optional(v.enumOf('data.type', TRANSFER_TYPES), undefined),
      accountBalance: v.unknown(),
    }),
  ],
  deleteTransferRecord: [v.number('id', { integer: true, min: 1 })],
  watchlistAdd: [
    v.object('input', {
      // 现有 UI 允许纯数字或带 sh/sz/bj 前缀的代码，这里只约束字符集，避免误拒历史写法
      stockCode: v.string('input.stockCode', { minLength: 1, maxLength: 32, pattern: /^[a-zA-Z0-9]+$/ }),
      stockName: v.string('input.stockName', { minLength: 1, maxLength: 64 }),
      buyThreshold: v.optionalNullable(v.number('input.buyThreshold', { positive: true })),
      sellThreshold: v.optionalNullable(v.number('input.sellThreshold', { positive: true })),
    }),
  ],
  watchlistUpdate: [
    v.number('id', { integer: true, min: 1 }),
    v.object('updates', {
      buyThreshold: v.optionalNullable(v.number('updates.buyThreshold', { positive: true })),
      sellThreshold: v.optionalNullable(v.number('updates.sellThreshold', { positive: true })),
      monitorEnabled: v.optional(v.boolean('updates.monitorEnabled'), undefined),
    }),
  ],
  klineGetTradeRecords: [v.string('stockCode', { minLength: 1, maxLength: 32 })],
  // 行情库直连更新通道均为无入参命令
  marketCalendarRefresh: [],
  // 直连更新证券名录与行业：无入参命令
  marketSecuritiesRefresh: [],
  marketSuspensionStatus: [],
  marketSuspensionRefresh: [],
  // 证券名录查询：keyword 允许空白串（由 repository trim 后决定是否过滤）
  marketSecuritiesList: [
    v.object('query', {
      keyword: v.optional(v.string('query.keyword', { allowEmpty: true, maxLength: 64 }), ''),
      type: v.optional(v.enumOf('query.type', ['ALL', 'STOCK', 'FUND']), 'ALL'),
      exchange: v.optional(v.enumOf('query.exchange', ['ALL', 'SH', 'SZ', 'BJ']), 'ALL'),
      status: v.optional(v.enumOf('query.status', ['active', 'all']), 'active'),
      page: v.optional(v.number('query.page', { integer: true, min: 1 }), 1),
      pageSize: v.optional(v.number('query.pageSize', { integer: true, min: 1, max: 200 }), 50),
    }),
  ],
  // 全市场 K 线只读查询：周期与复权必须显式传入，不做缺省兜底
  marketKlineQuery: [
    v.object('query', {
      stockCode: v.string('query.stockCode', { minLength: 1, maxLength: 32, pattern: /^[a-zA-Z0-9]+$/ }),
      period: v.enumOf('query.period', ['d', 'w', 'm']),
      adjust: v.enumOf('query.adjust', ['none', 'qfq', 'hfq']),
    }),
  ],
  // K 线区间更新：scope 为 market 时可省略 stockCode；stock 时必填，日期先后也在此校验
  marketKlineUpdate: [marketKlineUpdateValidator],
  // 行业同步：字段全部可选，缺省值由主进程决定；rps 上限与行情同步的 MAX_RPS 对齐
  marketIndustrySync: [
    v.object('request', {
      mode: v.optional(v.enumOf('request.mode', ['missing', 'all']), 'missing'),
      rps: v.optional(v.number('request.rps', { positive: true, max: 20 }), undefined),
      concurrency: v.optional(v.number('request.concurrency', { integer: true, min: 1, max: 10 }), undefined),
      forceRetryFailed: v.optional(v.boolean('request.forceRetryFailed'), false),
    }),
  ],
  marketIndustryStatus: [],
  marketIndustryCancel: [],
  // 形态相似性检索：全部可选字段由主进程补缺省值，校验只负责类型与边界
  analysisPatternSimilarityRun: [
    v.object('request', {
      requestId: v.optional(v.string('request.requestId', { maxLength: 64, pattern: /^[A-Za-z0-9-]+$/ }), undefined),
      stockCode: v.string('request.stockCode', { minLength: 6, maxLength: 6, pattern: /^\d{6}$/ }),
      asOfDate: v.optional(v.date('request.asOfDate'), undefined),
      windowLength: v.optional(v.number('request.windowLength', { integer: true, min: 5, max: 120 }), 20),
      scope: v.optional(v.enumOf('request.scope', ['stock', 'market']), 'market'),
      minShapeSimilarity: v.optional(v.number('request.minShapeSimilarity', { min: 0, max: 1 }), 0.9),
      // 0 = 不截断（默认），>0 时显式截断
      topK: v.optional(v.number('request.topK', { integer: true, min: 0, max: 5000 }), 0),
      horizons: v.optional(
        v.arrayOf(
          'request.horizons',
          v.number('request.horizons[]', { integer: true, min: 1, max: 250 }),
          { minLength: 1, maxLength: 10 }
        ),
        [1, 3, 5, 10, 20]
      ),
      rangeStart: v.optional(v.date('request.rangeStart'), undefined),
      includeInactive: v.optional(v.boolean('request.includeInactive'), true),
      industryMatchLevel: v.optional(v.enumOf('request.industryMatchLevel', ['primary', 'full']), 'primary'),
    }),
  ],
  analysisPatternSimilarityHits: [
    v.object('query', {
      requestId: v.string('query.requestId', { minLength: 1, maxLength: 64, pattern: /^[A-Za-z0-9-]+$/ }),
      offset: v.number('query.offset', { integer: true, min: 0 }),
      limit: v.optional(v.number('query.limit', { integer: true, min: 1, max: 200 }), 50),
    }),
  ],
  analysisPatternSimilarityCancel: [
    v.string('requestId', { minLength: 1, maxLength: 64 }),
  ],
} satisfies Record<string, readonly Validator[]>;
