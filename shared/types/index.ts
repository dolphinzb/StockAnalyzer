/**
 * 应用版本与运行环境信息
 * 由主进程 `app:info` 通道提供，供界面展示版本号与排障路径
 */
export interface AppInfo {
  /** 应用版本号（来自 package.json 的 version） */
  version: string;
  /**
   * 是否为未打包运行
   * 注意：语义仅为「当前是否以安装版运行」，与主进程内部的 isDev（含 NODE_ENV 判断）不同义
   */
  isDev: boolean;
  /** 数据库文件绝对路径 */
  dbPath: string;
  /** 日志目录绝对路径（不是当天日志文件路径） */
  logDir: string;
}

/**
 * 窗口 API 类型 - 通过 preload contextBridge 暴露给渲染进程
 */
export interface WindowAPI {
  platform: 'windows' | 'mac' | 'linux';
  versions: {
    node: string;
    chrome: string;
    electron: string;
  };
  minimize: () => void;
  maximize: () => void;
  close: () => void;
  isMaximized: () => Promise<boolean>;
  onMaximized: (callback: (isMaximized: boolean) => void) => void;
  /** 主窗口完成 ready-to-show（可显示）后回调，返回取消订阅函数 */
  onWindowReady: (callback: () => void) => () => void;
  /** 查询主窗口是否已 ready-to-show，避免渲染进程挂载过晚漏掉事件 */
  isWindowReady: () => Promise<boolean>;
  /** 获取应用版本与运行环境信息 */
  getAppInfo: () => Promise<AppInfo>;
  /** 打开数据库文件所在目录 */
  openDbDirectory: () => Promise<{ success: boolean; error?: string }>;
}

/**
 * 交易时间段配置
 */
export interface TradingConfig {
  morningStart: string;
  morningEnd: string;
  afternoonStart: string;
  afternoonEnd: string;
}

/**
 * 轮询配置
 */
export interface PollingConfig {
  interval: number;
}

/**
 * 行情数据源标识
 */
export type QuoteProviderId = 'sina' | 'eastmoney' | 'tencent';

/**
 * API配置
 */
export interface ApiConfig {
  /** 行情数据源 */
  provider: QuoteProviderId;
  /** 数据源端点：由 provider 派生，只读，不接受用户编辑 */
  url: string;
}

/**
 * 单条 MA 均线配置
 */
export interface MaLineConfig {
  /** 均线周期（交易日数） */
  period: number;
  /** 线条颜色（CSS 颜色值） */
  color: string;
  /** 是否显示该均线 */
  visible: boolean;
}

/**
 * MA 均线配置
 */
export interface MaConfig {
  /** 均线列表，按配置顺序绘制与展示 */
  lines: MaLineConfig[];
}

/**
 * 单条 MA 均线序列（含计算结果）
 */
export interface MaSeries extends MaLineConfig {
  /** 与收盘价序列等长的均线值；预热期或断点处为 null */
  values: Array<number | null>;
}

/**
 * tooltip / 图例中单个指标数值的展示项
 */
export interface IndicatorDisplayValue {
  /** 展示名称，如 MA5 / BOLL·MID / DIF */
  label: string;
  /** 数值颜色 */
  color: string;
  /** 该位置的指标值；预热期或断点处为 null */
  value: number | null;
  /** 精度口径：price 跟随证券价格精度，fixed2 固定两位小数 */
  precision: 'price' | 'fixed2';
}

/**
 * 默认 MA 均线配置（5/10/20/60），供前后端与测试共用同一份基准值
 */
export const DEFAULT_MA_CONFIG: MaConfig = {
  lines: [
    { period: 5, color: '#facc15', visible: true },
    { period: 10, color: '#f472b6', visible: true },
    { period: 20, color: '#38bdf8', visible: true },
    { period: 60, color: '#a78bfa', visible: true },
  ],
};

/** 副图指标类型 */
export type SubIndicatorType = 'macd' | 'kdj' | 'rsi';

/** BOLL 配置（主图叠加） */
export interface BollConfig {
  /** 是否显示 */
  visible: boolean;
  /** 中轨周期 */
  period: number;
  /** 标准差倍数 */
  multiplier: number;
  colors: {
    /** 中轨颜色 */
    mid: string;
    /** 上下轨与填充带颜色 */
    band: string;
  };
}

/** MACD 配置（副图） */
export interface MacdConfig {
  fast: number;
  slow: number;
  signal: number;
  colors: {
    dif: string;
    dea: string;
    /** 正柱颜色 */
    histUp: string;
    /** 负柱颜色 */
    histDown: string;
  };
}

/** KDJ 配置（副图） */
export interface KdjConfig {
  period: number;
  kPeriod: number;
  dPeriod: number;
  colors: {
    k: string;
    d: string;
    j: string;
  };
}

/** RSI 配置（副图） */
export interface RsiConfig {
  /** 周期列表（1~3 个） */
  periods: number[];
  /** 与 periods 等长的颜色列表 */
  colors: string[];
}

/**
 * 指标配置集合
 *
 * 副图是否显示由 `subPanes` 唯一定义（顺序即窗格顺序），副图指标不单独维护 visible。
 */
export interface IndicatorsConfig {
  /** 主图均线 */
  ma: MaConfig;
  /** 主图布林带 */
  boll: BollConfig;
  macd: MacdConfig;
  kdj: KdjConfig;
  rsi: RsiConfig;
  /** 副图指标顺序，0~2 项 */
  subPanes: SubIndicatorType[];
  /** 配置结构版本，便于后续迁移 */
  version: 1;
}

/** 默认指标配置：MA 5/10/20/60 可见，BOLL 隐藏，副图默认 MACD */
export const DEFAULT_INDICATORS_CONFIG: IndicatorsConfig = {
  ma: {
    lines: DEFAULT_MA_CONFIG.lines.map((line) => ({ ...line })),
  },
  boll: {
    visible: false,
    period: 20,
    multiplier: 2,
    colors: { mid: '#f59e0b', band: '#60a5fa' },
  },
  macd: {
    fast: 12,
    slow: 26,
    signal: 9,
    colors: { dif: '#facc15', dea: '#38bdf8', histUp: '#e53935', histDown: '#43a047' },
  },
  kdj: {
    period: 9,
    kPeriod: 3,
    dPeriod: 3,
    colors: { k: '#facc15', d: '#38bdf8', j: '#f472b6' },
  },
  rsi: {
    periods: [6, 12, 24],
    colors: ['#facc15', '#38bdf8', '#f472b6'],
  },
  subPanes: ['macd'],
  version: 1,
};

/**
 * 应用配置
 */
export interface AppConfig {
  trading: TradingConfig;
  polling: PollingConfig;
  api: ApiConfig;
  indicators: IndicatorsConfig;
}

/**
 * 配置API类型 - 通过 preload contextBridge 暴露给渲染进程
 */
export interface ConfigAPI {
  getConfig: () => Promise<AppConfig>;
  /** 成功返回 true；参数校验失败返回统一错误结构 */
  setConfig: (config: AppConfig) => Promise<boolean | IpcValidationErrorResult>;
  onConfigLoaded: (callback: (config: AppConfig) => void) => void;
}

/**
 * 单只证券的行情快照 —— 由各数据源适配器统一输出
 */
export interface QuoteSnapshot {
  /** 请求时的原始带前缀代码，如 sh600519 / bj920799（禁止按数据源字段反推前缀） */
  code: string;
  name: string;
  price: number;
  openPrice: number;
  prevClosePrice: number;
  highPrice: number;
  lowPrice: number;
  /** 该条是否有效（现价为 0 / "-" / 空字符串视为无效） */
  success: boolean;
  error?: string;
}

/**
 * API Provider 选项
 */
export interface ApiProviderOption {
  value: QuoteProviderId;
  label: string;
  /** 只读端点元数据，配置中的 api.url 由该值派生 */
  endpoint: string;
}

/**
 * API Provider 常量 —— TS 侧唯一的端点来源
 */
export const API_PROVIDERS: ApiProviderOption[] = [
  { value: 'sina', label: '新浪财经API', endpoint: 'https://hq.sinajs.cn/list=' },
  { value: 'eastmoney', label: '东方财富API', endpoint: 'https://push2.eastmoney.com/api/qt/ulist.np/get' },
  { value: 'tencent', label: '腾讯API', endpoint: 'https://web.sqt.gtimg.cn/q=' },
];

/**
 * 按 provider 取只读端点；未知值回退新浪，保证调用方不因脏配置崩溃
 */
export function getQuoteEndpoint(provider: QuoteProviderId): string {
  const found = API_PROVIDERS.find((p) => p.value === provider);
  return found ? found.endpoint : API_PROVIDERS[0].endpoint;
}

/**
 * Electron 版本信息
 */
export interface ElectronVersions {
  node: string;
  chrome: string;
  electron: string;
}

/**
 * 平台类型
 */
export type Platform = 'windows' | 'mac' | 'linux';

/**
 * IPC 通道名称
 */
export const IPC_CHANNELS = {
  WINDOW_MINIMIZE: 'window:minimize',
  WINDOW_MAXIMIZE: 'window:maximize',
  WINDOW_CLOSE: 'window:close',
  WINDOW_IS_MAXIMIZED: 'window:is-maximized',
  WINDOW_MAXIMIZED: 'window:maximized',
  WINDOW_READY: 'window:ready',
  WINDOW_IS_READY: 'window:is-ready',
  CONFIG_GET: 'config:get',
  CONFIG_SET: 'config:set',
  CONFIG_LOADED: 'config:loaded',
  INDEX_UPDATE: 'index:update',
  SECURITIES_REFRESH_PROGRESS: 'market:securities:refresh:progress',
  MARKET_KLINE_UPDATE_PROGRESS: 'market:kline:update:progress',
} as const;

/**
 * 指数涨跌方向
 */
export type IndexDirection = 'up' | 'down' | 'flat';

/**
 * 指数数据
 */
export interface IndexData {
  /** 指数代码 (sh000001/sz399001/sh000688) */
  code: string;
  /** 指数名称 (上证指数/深成指数) */
  name: string;
  /** 当前指数值 */
  price: number;
  /** 涨跌值 (可正可负) */
  change: number;
  /** 涨跌幅百分比 (如 1.25 表示 +1.25%) */
  changePercent: number;
  /** 涨跌方向 */
  direction: IndexDirection;
  /** ISO 格式最后更新时间 */
  lastUpdate: string;
}

/**
 * 指数数据状态
 */
export interface IndexDataState {
  /** 指数数组 */
  indices: IndexData[];
  /** 数据状态 */
  status: 'normal' | 'error';
  /** 错误信息 */
  errorMessage: string | null;
  /** 是否正在加载 */
  isLoading: boolean;
}

/**
 * 持仓调整计算输入参数
 */
export interface CalculatePositionInput {
  /** 总资金金额 */
  totalAmount: number;
  /** 当前股价 */
  currentPrice: number;
  /** 当前持仓数量（股） */
  currentHoldingCount: number;
  /** 持仓均价 */
  averageHoldingPrice: number;
}

/**
 * 持仓调整计算结果
 */
export interface PositionResult {
  /** 当前持仓成本金额 */
  currentPositionAmount: number;
  /** 目标持仓数量（股，向下取整到100的整数倍） */
  targetPosition: number;
  /** 目标持仓金额 */
  targetPositionAmount: number;
  /** 调整数量（正数为买入，负数为卖出） */
  adjustAmount: number;
  /** 偏差百分比 */
  deviationPercent: number;
}

/**
 * 开仓计算输入参数
 */
export interface CalculateOpenInput {
  /** 总资金金额 */
  totalAmount: number;
  /** 开仓股价 */
  openPrice: number;
}

/**
 * 开仓计算结果
 */
export interface OpenResult {
  /** 开仓金额（总资金的50%） */
  openAmount: number;
  /** 建议买入数量（股，向下取整到100的整数倍） */
  buyCount: number;
}

/**
 * 网格交易API类型 - 通过 preload contextBridge 暴露给渲染进程
 */
export interface GridAPI {
  calculatePosition(input: CalculatePositionInput): Promise<PositionResult>;
  calculateOpen(input: CalculateOpenInput): Promise<OpenResult>;
}

/**
 * 交易明细
 * 用于前端展示的交易明细数据
 */
export interface TradeDetail {
  /** 交易日期 */
  tradeDate: string;
  /** 交易类型 */
  tradeType: 'BUY' | 'SELL' | 'DIVIDEND';
  /** 交易价格 */
  tradePrice: number;
  /** 交易数量 */
  tradeCount: number;
  /** 持仓数量 */
  holdingCount: number;
  /** 单笔手续费 */
  fee: number;
}

/**
 * 历史开仓记录
 * 代表一只股票从开仓到清仓的完整交易周期
 */
export interface HistoricalTradeRecord {
  /** 唯一标识符（格式：stockCode_cycleIndex） */
  id: string;
  /** 股票代码 */
  stockCode: string;
  /** 股票名称 */
  stockName: string;
  /** 开仓时间（YYYY-MM-DD） */
  openTime: string;
  /** 清仓时间（YYYY-MM-DD） */
  closeTime: string;
  /** 总买入次数 */
  totalBuyCount: number;
  /** 总卖出次数 */
  totalSellCount: number;
  /** 总交易股数 */
  totalShares: number;
  /** 总买入金额 */
  totalBuyAmount: number;
  /** 总卖出金额 */
  totalSellAmount: number;
  /** 分红金额 */
  totalDividendAmount: number;
  /** 总手续费 */
  totalFees: number;
  /** 总盈利 */
  totalProfit: number;
  /** 盈利比例（百分比） */
  profitRatio: number;
}

/**
 * 历史开仓记录API类型 - 通过 preload contextBridge 暴露给渲染进程
 */
export interface HistoricalTradeAPI {
  /** 获取所有历史开仓记录 */
  getAll(): Promise<HistoricalTradeRecord[]>;
  /** 获取指定交易周期的交易明细 */
  getCycleDetails(cycleId: string): Promise<TradeDetail[]>;
}

/**
 * 新增交易记录的返回结果
 * 交易记录与资金明细在同一批次提交，失败时整个批次回滚并向上抛出异常
 */
export interface AddTradeResult {
  /** 交易记录 */
  record: any;
}

/**
 * 分页查询交易记录的返回结果
 */
export interface PaginatedTradeRecords {
  records: any[];
  total: number;
  hasMore: boolean;
}

/**
 * 持仓API类型 - 通过 preload contextBridge 暴露给渲染进程
 */
export interface PositionAPI {
  getPositions(): Promise<any[]>;
  getTradeRecords(stockCode: string, page?: number, pageSize?: number): Promise<PaginatedTradeRecords>;
  addTradeRecord(trade: any): Promise<AddTradeResult>;
  updateTradeRecord(trade: any): Promise<any>;
  deleteTradeRecord(id: number): Promise<boolean>;
  fetchPrices(stockCodes: string[]): Promise<any[]>;
  getStockName(stockCode: string): Promise<any>;
}

/**
 * 日志API类型 - 通过 preload contextBridge 暴露给渲染进程
 */
export interface LogAPI {
  /**
   * 读取日志内容
   * @param date 本地日期字符串（YYYY-MM-DD），省略时读取当天
   *             文件不存在时 error 为 'LOG_FILE_NOT_FOUND'，
   *             日期非法时 error 为 'INVALID_LOG_DATE'
   */
  readLog(date?: string): Promise<{ content: string; error: string | null }>;
  /** 获取保留窗口内存在的日志日期，按日期倒序 */
  listLogDates(): Promise<string[]>;
  /** 获取当天日志文件的绝对路径 */
  getLogPath(): Promise<string>;
  /** 在系统文件资源管理器中打开日志目录 */
  openLogDirectory(): Promise<{ success: boolean; error?: string }>;
}

/**
 * 备份执行结果
 * success 为 false 时 error MUST 包含可展示的失败原因
 */
export interface BackupResult {
  success: boolean;
  /** 成功时生成的备份文件路径 */
  backupPath?: string;
  /** 失败原因 */
  error?: string | null;
}

/** IPC 入参校验失败时各通道统一返回的错误结构 */
export interface IpcValidationErrorResult {
  success: false;
  code: 'INVALID_INPUT';
  channel: string;
  field: string;
  message: string;
}

/**
 * 备份 API 类型 - 通过 preload contextBridge 暴露给渲染进程
 */
export interface BackupAPI {
  manualBackup(): Promise<BackupResult>;
}

/**
 * 单只股票的一轮价格更新。
 * price 必须是有效正数才会下发；其余价格字段允许为空（日 K 回退时库内可能为 NULL）。
 */
export interface PriceUpdate {
  stockCode: string;
  price: number;
  openPrice: number | null;
  highPrice: number | null;
  lowPrice: number | null;
  prevClosePrice: number | null;
  priceChange: number | null;
  priceChangePercent: number | null;
  timestamp: string;
}

/**
 * 股票观察者API类型 - 通过 preload contextBridge 暴露给渲染进程
 */
export interface StockWatcherAPI {
  getWatchlist(): Promise<any[]>;
  addStock(stock: any): Promise<any>;
  updateStock(id: number, updates: any): Promise<any>;
  deleteStock(id: number): Promise<void>;
  /** 按完整的有序 id 列表重写自选股顺序，返回重排后的列表 */
  reorderWatchlist(orderedIds: number[]): Promise<any[]>;
  refreshPrices(): Promise<PriceUpdate[]>;
  getLastRefreshTime(): Promise<string | null>;
  onPriceUpdate(callback: (prices: PriceUpdate[]) => void): () => void;
  onAlert(callback: (alert: any) => void): () => void;
  onRefreshTimeUpdate(callback: (time: string) => void): () => void;
  onIndexUpdate(callback: (data: { indices: IndexData[]; status: 'normal' | 'error'; errorMessage?: string | null; timestamp: string }) => void): () => void;
}

/**
 * 策略类型
 */
export type StrategyType = 'equal_amount' | 'equal_ratio';

/**
 * 预设类别
 */
export type PresetCategory = 'half_position' | 'conservative' | 'balanced' | 'aggressive';

/**
 * 策略状态
 */
export type ApplicationStatus = 'active' | 'inactive';

/**
 * 网格策略实体
 */
export interface GridStrategy {
  id: number;
  name: string;
  strategy_type: StrategyType;
  base_price: number;  // 仅用于用户自定义策略，预设模板中为示例值
  grid_spacing: number;  // 等量：固定金额或百分比；等比：百分比(0.01-0.20)
  spacing_type?: 'fixed' | 'percentage';  // 间距类型：固定金额或百分比（仅等量网格使用）
  shares_per_grid: number;
  grid_levels: number;
  is_preset: boolean;
  preset_category?: PresetCategory;
  created_at: string;
  updated_at: string;
}

/**
 * 策略应用记录
 */
export interface StrategyApplication {
  id: number;
  strategy_id: number;
  stock_code: string;
  applied_at: string;
  status: ApplicationStatus;
}

/**
 * 网格层级数据
 */
export interface GridLevel {
  level: number;
  trigger_price: number;
  buy_shares: number;
  cost: number;
  cumulative_shares: number;
  cumulative_cost: number;
}

/**
 * 策略预览数据
 */
export interface StrategyPreview {
  strategy: GridStrategy;
  grids: GridLevel[];
  total_funds_required: number;
  max_shares: number;
}

/**
 * 创建/更新策略输入
 */
export interface CreateStrategyInput {
  name: string;
  strategy_type: StrategyType;
  base_price: number;
  grid_spacing: number;
  spacing_type?: 'fixed' | 'percentage';  // 间距类型，默认 fixed
  shares_per_grid: number;
  grid_levels: number;
}

export interface UpdateStrategyInput extends Partial<CreateStrategyInput> {
  id: number;
}

/**
 * 网格策略API类型 - 通过 preload contextBridge 暴露给渲染进程
 */
export interface GridStrategyAPI {
  getAllStrategies(): Promise<GridStrategy[]>;
  getPresetStrategies(): Promise<GridStrategy[]>;
  createStrategy(input: CreateStrategyInput): Promise<GridStrategy>;
  updateStrategy(input: UpdateStrategyInput): Promise<GridStrategy>;
  deleteStrategy(id: number): Promise<void>;
  previewStrategy(strategy: CreateStrategyInput): Promise<StrategyPreview>;
  applyStrategyToStock(strategyId: number, stockCode: string): Promise<StrategyApplication>;
  getStockStrategy(stockCode: string): Promise<GridStrategy | null>;
  deactivateStockStrategy(stockCode: string): Promise<void>;
  isStrategyInUse(strategyId: number): Promise<boolean>;
  getStrategyUsageInfo(strategyId: number): Promise<Array<{ stock_code: string; applied_at: string }>>;
}

/**
 * 资金明细记录
 * 用于资金管理的资金明细实体（原转账记录升级为资金明细）
 */
export interface TransferRecord {
  /** 唯一标识符 */
  id: number;
  /** 日期 (YYYY-MM-DD) */
  transferDate: string;
  /** 金额（正数） */
  amount: number;
  /** 资金类型：IN(转入)、OUT(转出)、DIVIDEND(股息)、DIVIDEND_TAX(股息扣税)、STOCK_BUY(股票买入)、STOCK_SELL(股票卖出)、INTEREST(利息) */
  type: 'IN' | 'OUT' | 'DIVIDEND' | 'DIVIDEND_TAX' | 'STOCK_BUY' | 'STOCK_SELL' | 'INTEREST';
  /** 账户余额（自动计算或手动设置） */
  accountBalance: number;
  /** 关联的交易记录ID(可选,仅股票交易相关记录有值) */
  tradeRecordId?: number | null;
  /** 创建时间 (ISO 8601) */
  createdAt?: string;
  /** 更新时间 (ISO 8601) */
  updatedAt?: string;
}

/**
 * 盈亏统计
 * 指定时间段内的盈亏计算结果
 * 盈亏公式：盈亏金额=(期末账户余额+期末持仓市值)-(期初账户余额+期初持仓市值)+(转出金额-转入金额)
 */
export interface ProfitStatistics {
  /** 开始日期 (YYYY-MM-DD) - 期初 */
  startDate: string;
  /** 结束日期 (YYYY-MM-DD) - 期末 */
  endDate: string;
  /** 期初账户余额（来自transfer_records表截止期初日期最近记录的account_balance） */
  openingAccountBalance: number;
  /** 期末账户余额（来自transfer_records表截止期末日期最近记录的account_balance） */
  closingAccountBalance: number;
  /** 期初持仓市值（来自kline_daily各持股收盘价×持仓数量之和） */
  openingHoldingsValue: number;
  /** 期末持仓市值（来自kline_daily各持股收盘价×持仓数量之和） */
  closingHoldingsValue: number;
  /** 期初持仓股数（各持股holding_count之和，口径与持仓市值一致：仅统计有K线数据的持股） */
  openingHoldingsCount: number;
  /** 期末持仓股数（各持股holding_count之和，口径与持仓市值一致） */
  closingHoldingsCount: number;
  /** 转入总金额（来自transfer_records表IN类型amount之和） */
  totalIn: number;
  /** 转出总金额（来自transfer_records表OUT类型amount之和） */
  totalOut: number;
  /** 盈亏金额 = (closingAccountBalance+closingHoldingsValue)-(openingAccountBalance+openingHoldingsValue)+(totalOut-totalIn) */
  profit: number;
}

/**
 * 年度盈亏数据
 * 用于年度盈亏柱状图展示
 */
export interface AnnualProfitData {
  /** 年份 (YYYY) */
  year: number;
  /** 年初账户余额 */
  openingAccountBalance: number;
  /** 年末账户余额 */
  closingAccountBalance: number;
  /** 年初持仓市值 */
  openingHoldingsValue: number;
  /** 年末持仓市值 */
  closingHoldingsValue: number;
  /** 年度转入总额 */
  totalIn: number;
  /** 年度转出总额 */
  totalOut: number;
  /** 年度盈亏金额 */
  profit: number;
}

/**
 * 月度盈亏数据
 * 用于月度盈亏柱状图展示
 */
export interface MonthlyProfitData {
  /** 月份 (YYYY-MM) */
  month: string;
  /** 月初账户余额 */
  openingAccountBalance: number;
  /** 月末账户余额 */
  closingAccountBalance: number;
  /** 月初持仓市值 */
  openingHoldingsValue: number;
  /** 月末持仓市值 */
  closingHoldingsValue: number;
  /** 月度转入总额 */
  totalIn: number;
  /** 月度转出总额 */
  totalOut: number;
  /** 月度盈亏金额 */
  profit: number;
}

/**
 * 资金明细记录输入（新增时使用）
 */
export interface TransferRecordInput {
  transferDate: string;
  amount: number;
  type: 'IN' | 'OUT' | 'DIVIDEND' | 'DIVIDEND_TAX' | 'STOCK_BUY' | 'STOCK_SELL' | 'INTEREST';
}

/**
 * 资金明细记录更新（修改时使用）
 */
export interface TransferRecordUpdate {
  transferDate?: string;
  amount?: number;
  type?: 'IN' | 'OUT' | 'DIVIDEND' | 'DIVIDEND_TAX' | 'STOCK_BUY' | 'STOCK_SELL' | 'INTEREST';
  accountBalance?: number; // 允许手动修改账户余额
}

/**
 * 单只持仓标的的市值明细
 * 用于资金统计页「持仓明细」表格与资产分布饼图的逐只展示
 */
export interface HoldingMarketDetail {
  /** 标的价格代码 */
  stockCode: string;
  /** 标的名称 */
  stockName: string;
  /** 持仓数量 */
  holdingCount: number;
  /** 最新收盘价（无行情数据时为 0） */
  closePrice: number;
  /** 单只持仓市值（收盘价 × 持仓数量，保留两位小数；无行情数据时为 0） */
  marketValue: number;
  /** 是否存在可用的行情数据（false 时市值无法计算） */
  hasKlineData: boolean;
}

/**
 * 资金概览数据
 * 包含当前账户余额、持仓市值和总资产，以及逐只持仓明细
 */
export interface FundOverview {
  /** 当前账户余额（元） */
  currentAccountBalance: number;
  /** 当前持仓总市值（元） */
  currentHoldingsMarketValue: number;
  /** 总资产（账户余额 + 持仓市值，元） */
  totalAssets: number;
  /** 逐只持仓市值明细（按当前持仓口径，仅包含 holding_count > 0 的标的） */
  holdings: HoldingMarketDetail[];
}

/**
 * 月度资金数据
 * 记录某个月末的账户余额、持仓市值和总资产
 */
export interface MonthlyFundData {
  /** 月份标识 (YYYY-MM) */
  month: string;
  /** 月末账户余额（元） */
  endOfMonthAccountBalance: number;
  /** 月末持仓总市值（元） */
  endOfMonthHoldingsMarketValue: number;
  /** 月末总资产（元） */
  endOfMonthTotalAssets: number;
}

/**
 * 饼图数据项
 * 用于饼图展示的数据结构
 */
export interface PieChartDataItem {
  /** 数据标签（如"账户余额"、"持仓市值"） */
  label: string;
  /** 数值（元） */
  value: number;
  /** 颜色（CSS颜色值） */
  color: string;
  /** 占比（百分比数值，如 45.5 表示 45.5%） */
  percentage: number;
}

/**
 * 资金管理API类型 - 通过 preload contextBridge 暴露给渲染进程
 */
export interface FundManagementAPI {
  /** 获取分页的转账记录列表 */
  getTransferRecords(limit: number, offset: number, types?: string[]): Promise<TransferRecord[]>;
  /** 新增转账记录 */
  addTransferRecord(record: TransferRecordInput): Promise<{ id: number }>;
  /** 更新转账记录 */
  updateTransferRecord(id: number, data: TransferRecordUpdate): Promise<{ success: boolean }>;
  /** 删除转账记录 */
  deleteTransferRecord(id: number): Promise<{ success: boolean }>;
  /** 获取指定时间段的盈亏统计（包含期初/期末账户余额、持仓市值、转入/转出金额） */
  getProfitStatistics(startDate: string, endDate: string): Promise<ProfitStatistics>;
  /** 获取指定日期的持仓市值（使用kline_daily收盘价计算） */
  getHoldingsMarketValue(date: string): Promise<HoldingsMarketValueResult>;
  /** 获取指定时间段内的资金转入转出统计（来自transfer_records表IN/OUT类型） */
  getTradeStatsInRange(startDate: string, endDate: string): Promise<TradeStatsResult>;
  /** 获取账户余额（从资金明细最后一条记录获取） */
  getAccountBalance(): Promise<number>;
  /** 获取指定日期之前的期初余额 */
  getOpeningBalance(date: string): Promise<number>;
  /** 获取年度盈亏数据（从2024年开始到当前年份） */
  getAnnualProfitData(): Promise<AnnualProfitData[]>;
  /** 获取月度盈亏数据（过去24个月） */
  getMonthlyProfitData(): Promise<MonthlyProfitData[]>;
  /** 获取当前资金概览（账户余额 + 持仓市值 + 总资产） */
  getFundOverview(): Promise<FundOverview>;
  /** 获取过去60个月的月度资金数据（月末账户余额 + 月末持仓市值 + 月末总资产） */
  getMonthlyFundData(): Promise<MonthlyFundData[]>;
}

/**
 * 持仓市值计算结果
 * 指定日期的持仓市值明细
 */
export interface HoldingsMarketValueResult {
  /** 持仓总市值（元） */
  marketValue: number;
  /** 各持股明细 */
  details: Array<{
    /** 股票代码 */
    stockCode: string;
    /** 股票名称 */
    stockName: string;
    /** 收盘价 */
    closePrice: number;
    /** 持仓数量 */
    holdingCount: number;
    /** 个股市值 */
    marketValue: number;
  }>;
  /** 无K线数据的股票代码列表 */
  missingKlineStocks: string[];
}

/**
 * 交易统计结果
 * 指定时间段内的交易统计数据
 */
export interface TradeStatsResult {
  /** 转入总额（BUY类型交易总金额，含手续费） */
  totalIn: number;
  /** 转出总额（SELL类型交易总金额，扣除手续费和印花税） */
  totalOut: number;
}

/**
 * 交易记录
 * 代表一笔股票交易记录（买入/卖出/分红）
 */
export interface TradeRecord {
  /** 唯一标识符 */
  id: number;
  /** 股票代码 */
  stockCode: string;
  /** 股票名称 */
  stockName: string;
  /** 交易日期 (YYYY-MM-DD) */
  tradeDate: string;
  /** 交易类型 */
  tradeType: 'BUY' | 'SELL' | 'DIVIDEND';
  /** 交易价格 */
  tradePrice: number;
  /** 交易数量 */
  tradeCount: number;
  /** 持仓数量 */
  holdingCount: number;
  /** 持仓均价 */
  holdingPrice: number;
}

/**
 * K线周期
 * d 日线 | w 周线 | m 月线
 * 每个周期对应独立的数据表（kline_daily / kline_weekly / kline_monthly）
 */
export type KlinePeriod = 'd' | 'w' | 'm';

/** 全部K线周期（顺序：日、周、月） */
export const KLINE_PERIODS: KlinePeriod[] = ['d', 'w', 'm'];

/** K线周期中文标签 */
export const KLINE_PERIOD_LABELS: Record<KlinePeriod, string> = {
  d: '日线',
  w: '周线',
  m: '月线',
};

/**
 * K线数据记录
 * 代表一只股票某一天的日K线数据
 */
export interface KlineData {
  /** 唯一标识符 */
  id: number;
  /** 股票代码（纯数字，与自选股表一致） */
  stockCode: string;
  /** 交易日期 (YYYY-MM-DD) */
  tradeDate: string;
  /** 复权类型：'' 不复权 | 'qfq' 前复权 */
  adjustType: '' | 'qfq';
  /** 开盘价 */
  open: number | null;
  /** 收盘价 */
  close: number | null;
  /** 最高价 */
  high: number | null;
  /** 最低价 */
  low: number | null;
  /** 成交量 */
  volume: number | null;
  /** 成交额 */
  amount: number | null;
  /** 振幅(%) */
  amplitude: number | null;
  /** 涨跌幅(%) */
  changePercent: number | null;
  /** 涨跌额 */
  changeAmount: number | null;
  /** 换手率(%) */
  turnoverRate: number | null;
  /** 创建时间 (ISO 8601) */
  createdAt: string;
  /** 更新时间 (ISO 8601) */
  updatedAt: string;
}

/**
 * K线数据API类型 - 通过 preload contextBridge 暴露给渲染进程
 *
 * 数据来源为行情库 `market_data.db`（业务库 K 线表已停写），因此不再提供下载相关方法。
 */
export interface KlineAPI {
  /** 获取K线图展示数据（从行情库读取，支持周期与前复权/不复权切换） */
  getChartData(stockCode: string, adjustType: '' | 'qfq', period: KlinePeriod): Promise<KlineData[]>;
  /** 获取交易记录数据（复用已有TradeRecord实体，查询全部历史记录） */
  getTradeRecords(stockCode: string): Promise<TradeRecord[]>;
}

// ==================== 全市场行情库（market_data.db） ====================

/** 同步控制状态（meta.sync_control_state） */
export type MarketSyncState = 'idle' | 'running' | 'completed' | 'failed';

/** 同步运行模式 */
export type MarketSyncMode = 'full' | 'incremental' | 'universe';

/** 同步数据类型 */
export type MarketDataKind =
  | 'active_codes'
  | 'delisted_codes'
  | 'calendar'
  | 'raw_daily';

/** 失败任务（页面失败任务表） */
export interface MarketFailedTask {
  /** 任务键：`<stock_code>:<data_kind>` 或 `__MARKET__:<data_kind>` */
  taskKey: string;
  stockCode: string | null;
  stockName: string | null;
  dataKind: MarketDataKind;
  /** 已自动重试次数 */
  retryCount: number;
  lastError: string | null;
  /** 下次重试时间（ISO 字符串），无排期时为 null */
  nextRetryAt: string | null;
}

/** 停复牌数据状态 */
export type SuspensionDataState = 'ok' | 'stale' | 'unavailable';

/** 当日停牌/复牌清单项 */
export interface MarketSuspensionItem {
  /** 6 位证券代码 */
  stockCode: string;
  /** 证券名称 */
  stockName: string;
  /** 停牌起始日（YYYY-MM-DD） */
  suspendDate: string;
  /** 预计复牌日（YYYY-MM-DD），仅展示 */
  expectedResumeDate: string | null;
  /** 已确认复牌日（YYYY-MM-DD），未复牌为 null */
  actualResumeDate: string | null;
  /** 停牌原因 */
  reason: string | null;
}

/** 当日停复牌状态（market:suspension:status 返回体） */
export interface MarketSuspensionStatus {
  /** 最新交易日（YYYY-MM-DD） */
  latestTradeDate: string | null;
  /** 当日仍在停牌的证券数 */
  suspendedCount: number;
  /** 当日新增停牌数 */
  newlySuspendedCount: number;
  /** 当日复牌数 */
  resumedCount: number;
  /** 当日停牌清单 */
  suspended: MarketSuspensionItem[];
  /** 当日复牌清单 */
  resumed: MarketSuspensionItem[];
  /** 停复牌数据状态 */
  dataState: SuspensionDataState;
  /** 最近成功采集时间（ISO 字符串），从未成功为 null */
  updatedAt: string | null;
}

/** 行情库同步状态（market:sync:status 返回体） */
export interface MarketSyncStatus {
  state: MarketSyncState;
  mode: MarketSyncMode | null;
  total: number;
  pending: number;
  running: number;
  success: number;
  failed: number;
  /**
   * 真实待补任务的有效缺失首日最小值（YYYY-MM-DD）。
   * 跳过已确认停牌覆盖的交易日，不含停牌覆盖任务。
   */
  earliestMissingDate: string | null;
  /** 最新交易日（YYYY-MM-DD） */
  latestTradeDate: string | null;
  /** 真实待补任务数，不含停牌覆盖任务 */
  incrementalTaskCount: number;
  /** 来自停复牌事件的当日停牌数 */
  suspendedCount: number;
  /** 当日新增停牌数 */
  newlySuspendedCount: number;
  /** 当日复牌数 */
  resumedCount: number;
  /** 因已确认停牌覆盖而排除的任务数 */
  suspensionCoveredTaskCount: number;
  /** 停牌覆盖任务中最早的缺失首日（YYYY-MM-DD） */
  suspensionCoveredEarliestDate: string | null;
  /** 停复牌数据状态 */
  suspensionDataState: SuspensionDataState;
  /** 停复牌数据最近成功采集时间（ISO 字符串） */
  suspensionDataUpdatedAt: string | null;
  currentTaskKey: string | null;
  currentStockCode: string | null;
  currentStockName: string | null;
  lastError: string | null;
  /** 状态更新时间（ISO 字符串） */
  updatedAt: string;
  /** 失败任务列表（最多 50 条） */
  failedTasks: MarketFailedTask[];
}

/** 单条真实待补任务明细（market:sync:pending-tasks 返回体） */
export interface MarketPendingTaskItem {
  /** 任务键：`代码:raw_daily` */
  taskKey: string;
  /** 6 位证券代码 */
  stockCode: string;
  /** 证券名称 */
  stockName: string | null;
  /** 证券类型：股票 / 场内基金 */
  securityType: SecuritiesDirectoryType | null;
  /** 最后一次成功日期（YYYY-MM-DD） */
  lastSuccessDate: string | null;
  /** 缺失起始日（YYYY-MM-DD），含停牌日 */
  firstMissingDate: string | null;
}

/** 同步控制命令返回体 */
export interface MarketSyncControlResult {
  success: boolean;
  error?: string;
}

/** 手动更新交易日历返回体（不经过任务链路） */
export interface MarketCalendarRefreshResult {
  success: boolean;
  /** 本次写入的交易日条数 */
  written?: number;
  error?: string;
}

/** 直连更新证券名录与行业的结果 */
export interface SecuritiesRefreshResult {
  success: boolean;
  /** 名录总数 */
  total?: number;
  /** 在市数量 */
  active?: number;
  /** 本次写入行业条的个股数 */
  industryUpdated?: number;
  error?: string;
}

/** 直连更新进度阶段 */
export type SecuritiesRefreshStage = 'universe' | 'industry' | 'done';

/** 单个步骤的状态 */
export type SecuritiesRefreshStepStatus = 'pending' | 'running' | 'done' | 'failed';

/** 步骤进度快照 */
export interface SecuritiesRefreshStep {
  id: string;
  label: string;
  status: SecuritiesRefreshStepStatus;
  /** 本条步骤处理的证券数量（抓取来源或行业写入数） */
  count?: number;
  durationMs?: number;
  error?: string;
  /** 步骤开始时间（epoch ms），用于前端计算进行中耗时 */
  startedAt?: number;
}

/** 主进程上报的单步更新 */
export type SecuritiesRefreshStepUpdate = Pick<
  SecuritiesRefreshStep,
  'id' | 'status' | 'count' | 'durationMs' | 'error' | 'startedAt'
>;

/** 固定步骤顺序与标签（主进程与渲染进程共用） */
export const SECURITIES_REFRESH_STEPS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'sse_active', label: '上交所名录' },
  { id: 'szse_active', label: '深交所名录' },
  { id: 'bse_active', label: '北交所名录' },
  { id: 'sse_fund', label: '上交所基金名录' },
  { id: 'szse_fund', label: '深交所基金名录' },
  { id: 'sdk_codes', label: 'SDK 代码列表' },
  { id: 'sse_delist', label: '上交所退市清单' },
  { id: 'szse_delist', label: '深交所退市清单' },
  { id: 'bse_delist', label: '北交所退市兜底' },
  { id: 'merge', label: '写入证券名录' },
  { id: 'industry', label: '补齐行业' },
];

/** 直连更新进度事件负载（只读推送，不写库、不参与任务调度） */
export interface SecuritiesRefreshProgress {
  stage: SecuritiesRefreshStage;
  /** 完整步骤快照；每次推送整体替换 */
  steps?: SecuritiesRefreshStep[];
  /** industry 阶段：已处理个股数 */
  processed?: number;
  /** industry 阶段：待处理总数；done 阶段：名录总数 */
  total?: number;
  /** done 阶段：是否成功 */
  success?: boolean;
  error?: string;
  /** done 阶段：在市数量 */
  active?: number;
  /** done 阶段：写入行业数量 */
  industryUpdated?: number;
}

/** 证券名录交易所筛选：ALL 表示不限 */
export type SecuritiesExchangeFilter = 'ALL' | 'SH' | 'SZ' | 'BJ';

/** 证券名录在市状态筛选：active 仅在市，all 含退市 */
export type SecuritiesStatusFilter = 'active' | 'all';

/** 证券名录类型筛选：ALL 表示不限 */
export type SecuritiesTypeFilter = 'ALL' | 'STOCK' | 'FUND';

/** 证券名录查询入参（各字段均可缺省，由主进程补默认值） */
export interface SecuritiesDirectoryQuery {
  keyword?: string;
  type?: SecuritiesTypeFilter;
  exchange?: SecuritiesExchangeFilter;
  status?: SecuritiesStatusFilter;
  /** 从 1 开始 */
  page?: number;
  pageSize?: number;
}

/** 证券类型：股票或场内基金（由代码经 isFund 推导） */
export type SecuritiesDirectoryType = 'STOCK' | 'FUND';

/** 证券名录列表项（不含任何价格字段） */
export interface SecuritiesDirectoryItem {
  code: string;
  name: string;
  exchange: 'SH' | 'SZ' | 'BJ';
  type: SecuritiesDirectoryType;
  /** 当前行业分类；未同步或确认无行业时为 null */
  industry: string | null;
  listDate: string | null;
  delistDate: string | null;
  isActive: boolean;
  codeSource: string;
}

/** 证券名录分页结果 */
export interface SecuritiesDirectoryPage {
  items: SecuritiesDirectoryItem[];
  total: number;
  page: number;
  pageSize: number;
}

/** 全市场 K 线查询周期：d 日线 | w 周线 | m 月线 */
export type MarketKlinePeriod = 'd' | 'w' | 'm';

/** 全市场 K 线复权类型：none 不复权 | qfq 前复权 | hfq 后复权 */
export type MarketKlineAdjust = 'none' | 'qfq' | 'hfq';

/** 全市场 K 线查询入参 */
export interface MarketKlineQuery {
  stockCode: string;
  period: MarketKlinePeriod;
  adjust: MarketKlineAdjust;
}

/** 全市场 K 线统一返回记录（涨跌字段由主进程按口径提供，渲染进程不重算） */
export interface MarketKlineBar {
  tradeDate: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
  amount: number | null;
  turnoverRate: number | null;
  amplitude: number | null;
  changePercent: number | null;
  changeAmount: number | null;
}

/** K 线区间更新范围：全市场 / 单只证券 */
export type MarketKlineUpdateScope = 'market' | 'stock';

/** 全市场更新覆盖的证券状态：在市 / 退市 */
export type MarketKlineUpdateUniverse = 'active' | 'delisted';

/** K 线区间更新入参（日期格式 YYYY-MM-DD） */
export interface MarketKlineUpdateRequest {
  scope: MarketKlineUpdateScope;
  /** scope = 'stock' 时必填 */
  stockCode?: string;
  /** 仅 scope = 'market' 生效，缺省按 'active' 处理 */
  universe?: MarketKlineUpdateUniverse;
  startDate: string;
  endDate: string;
}

/** 更新步骤状态 */
export type MarketKlineUpdateStepStatus = 'pending' | 'running' | 'done' | 'failed';

/** 更新步骤快照 */
export interface MarketKlineUpdateStep {
  id: string;
  label: string;
  status: MarketKlineUpdateStepStatus;
  /** 该步骤处理的日线/周期条数 */
  count?: number;
  durationMs?: number;
  error?: string;
  /** 步骤开始时间（epoch ms），用于前端计算进行中耗时 */
  startedAt?: number;
  /** 附加说明，例如「已请求 3 次」 */
  detail?: string;
}

/** 主进程上报的单步更新 */
export type MarketKlineUpdateStepUpdate = Pick<
  MarketKlineUpdateStep,
  'id' | 'status' | 'count' | 'durationMs' | 'error' | 'startedAt' | 'detail'
>;

/** 更新进度阶段 */
export type MarketKlineUpdateStage = 'running' | 'done';

/** 固定步骤顺序与标签（主进程与渲染进程共用） */
export const MARKET_KLINE_UPDATE_STEPS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'prepare', label: '准备更新范围' },
  { id: 'download', label: '拉取日线（搜狐）' },
  { id: 'write', label: '写入原始日线' },
  { id: 'factors', label: '重建复权因子' },
  { id: 'periods', label: '重建周/月线' },
  { id: 'quality', label: '质量检查与缺口记录' },
];

/** 单只证券更新失败记录 */
export interface MarketKlineUpdateFailure {
  stockCode: string;
  stockName: string | null;
  error: string;
}

/** 更新结果 */
export interface MarketKlineUpdateResult {
  success: boolean;
  error?: string;
  scope: MarketKlineUpdateScope;
  /** 本次更新的证券总数 */
  totalSecurities?: number;
  /** 已处理证券数 */
  processed?: number;
  successCount?: number;
  failedCount?: number;
  /** 写入（含 UPSERT 覆盖）的日线条数合计 */
  barsWritten?: number;
  /** 向数据源发起的请求次数合计 */
  requests?: number;
  /** 实际写入的最早交易日 */
  firstDate?: string | null;
  /** 实际写入的最新交易日 */
  latestDate?: string | null;
  /** 本次记录的质量异常条数 */
  issueCount?: number;
  /** 失败样例（最多保留若干条） */
  failed?: MarketKlineUpdateFailure[];
}

/** 主进程内部更新事件：步骤变更 + 总体计数 */
export interface MarketKlineUpdateEvent {
  step?: MarketKlineUpdateStepUpdate;
  total?: number;
  processed?: number;
  successCount?: number;
  failedCount?: number;
  currentStockCode?: string | null;
  currentStockName?: string | null;
  bars?: number;
  requests?: number;
  firstDate?: string | null;
  latestDate?: string | null;
}

/** 更新进度事件负载 */
export interface MarketKlineUpdateProgress {
  stage: MarketKlineUpdateStage;
  scope: MarketKlineUpdateScope;
  /** 完整步骤快照；每次推送整体替换 */
  steps: MarketKlineUpdateStep[];
  total?: number;
  processed?: number;
  successCount?: number;
  failedCount?: number;
  currentStockCode?: string | null;
  currentStockName?: string | null;
  /** 已写入日线条数 */
  bars?: number;
  firstDate?: string | null;
  latestDate?: string | null;
  success?: boolean;
  error?: string;
  result?: MarketKlineUpdateResult;
}

/** 行情库管理 API（preload 暴露） */
export interface MarketDataAPI {
  getStatus(): Promise<MarketSyncStatus>;
  /** 直接下载并更新交易日历，不创建任务、不修改同步控制状态 */
  refreshCalendar(): Promise<MarketCalendarRefreshResult>;
  /** 真实待补任务明细（与 incrementalTaskCount 同口径） */
  getPendingTasks(): Promise<MarketPendingTaskItem[]>;
  startFullBackfill(): Promise<MarketSyncControlResult>;
  refreshUniverse(): Promise<MarketSyncControlResult>;
  runIncremental(): Promise<MarketSyncControlResult>;
  retryFailed(): Promise<MarketSyncControlResult>;
  /** 直连抓取名录与缺失行业并写入本地库，不经过任务调度 */
  refreshSecurities(): Promise<SecuritiesRefreshResult>;
  /** 订阅直连更新的只读进度事件，返回取消订阅函数 */
  onRefreshProgress(callback: (progress: SecuritiesRefreshProgress) => void): () => void;
  getSuspensionStatus(): Promise<MarketSuspensionStatus>;
  refreshSuspensions(): Promise<MarketSyncControlResult>;
  listSecurities(query?: SecuritiesDirectoryQuery): Promise<SecuritiesDirectoryPage>;
  queryKline(query: MarketKlineQuery): Promise<MarketKlineBar[]>;
  /** 全市场或单只证券指定区间直接更新（不经过任务调度） */
  updateKline(request: MarketKlineUpdateRequest): Promise<MarketKlineUpdateResult>;
  /** 订阅 K 线更新进度事件，返回取消订阅函数 */
  onKlineUpdateProgress(callback: (progress: MarketKlineUpdateProgress) => void): () => void;
}

/** 行业同步模式：补齐缺失 / 全量重刷 */
export type IndustrySyncMode = 'missing' | 'all';

/** 行业同步请求 */
export interface IndustrySyncRequest {
  /** 同步模式，默认 missing */
  mode?: IndustrySyncMode;
  /** 固定请求速率（req/s）；缺省走「单并发 + 1~2 秒随机间隔」，仅调试/测试使用 */
  rps?: number;
  /** 并发在途请求数，缺省 1；行业接口按页浏览，加大并发只会提高被风控的概率 */
  concurrency?: number;
  /** 是否把此前失败的标的重新纳入，默认 false */
  forceRetryFailed?: boolean;
}

/** 行业覆盖率（只统计个股，场内基金不参与行业同步） */
export interface IndustryCoverage {
  /** 个股总数 */
  total: number;
  /** 已写入行业数 */
  success: number;
  /** 最近一次失败数 */
  failed: number;
  /** 接口确认查不到行业（多为退市股）数量 */
  skipped: number;
  /** 行业仍为空的标的数 */
  missing: number;
  /** 最近一次成功同步时间（epoch 秒） */
  lastSyncedAt: number | null;
  /** 超过陈旧阈值仍需刷新的标的数 */
  staleCount: number;
}

/** 行业同步运行态与覆盖率 */
export interface IndustrySyncStatus {
  running: boolean;
  mode: IndustrySyncMode | null;
  processed: number;
  total: number;
  startedAt: number | null;
  /** 上次同步被熔断的原因；未被熔断时为 null */
  abortedReason: string | null;
  coverage: IndustryCoverage;
}

/** 行业数据 API（preload 暴露） */
export interface IndustryAPI {
  sync(request?: IndustrySyncRequest): Promise<MarketSyncControlResult>;
  getStatus(): Promise<IndustrySyncStatus>;
  cancel(): Promise<void>;
}

/**
 * 网格仿真间距类型
 * fixed: 固定金额等差网格；percentage: 等比网格（每档按上一档 × (1+spacing)）
 */
export type GridSpacingType = 'fixed' | 'percentage';

/**
 * 网格交易仿真输入参数
 */
export interface GridSimulationInput {
  /** 开始日期 (YYYY-MM-DD) */
  startDate: string;
  /** 股票代码（纯数字） */
  stockCode: string;
  /** 初始资金（元） */
  initialCapital: number;
  /** 网格上限价格 */
  upperLimit: number;
  /** 网格下限价格 */
  lowerLimit: number;
  /** 网格间距（fixed 为金额，percentage 为比例，如 0.05 表示 5%） */
  spacing: number;
  /** 间距类型 */
  spacingType: GridSpacingType;
  /**
   * 每格交易股数（向下取整到 100）。
   * 为 null 时由系统按「初始资金 / 档位数 / 触发价」自动估算（再向下取整到 100 股）。
   */
  sharesPerGrid: number | null;
  /** 手续费率（默认 0.00025） */
  commissionRate: number;
  /** 最低手续费（默认 5） */
  minFee: number;
  /** 印花税（默认 0.0005，仅卖出） */
  stampTaxRate: number;
  /** 每股年股息（首版预留，默认 0，算法忽略） */
  dividendPerShare: number;
  /**
   * 买入触发价（阈值全仓策略 strategy5 专用）。当日收盘价 ≤ 此价且空仓时，用全部可用资金全仓买入。
   */
  buyThreshold?: number | null;
  /**
   * 卖出触发价（阈值全仓策略 strategy5 专用）。当日收盘价 ≥ 此价且持仓时，清仓卖出全部持仓。
   * 卖出触发价须高于买入触发价，避免同一交易日反复横跳。
   */
  sellThreshold?: number | null;
  /**
   * 网格仿真策略。
   * - 'strategy1'（默认）：上涨穿越时一次性卖出栈顶批次的全部持仓（整批清仓，触发偏移 1 格）。
   * - 'strategy2'：上涨穿越时，对所有「已穿越待减」批次各卖出其买入量的一半（分步减仓，触发偏移 1 格）。
   * - 'strategy3'：与 strategy1 同为整批清仓，但触发档位改为「高两格」——在 level[i] 买入、须上穿 level[i+2] 时才整批卖出。
   * - 'strategy4'（半仓平衡）：不依赖固定批次机械买卖，而是基于「持仓市值与现金偏差」动态买卖——目标持仓金额 = 可用资金 / 2，
   *   偏差超过 ±5% 时按「目标持仓股数 − 当前持仓股数」买入/卖出（取整到 100 股），否则不操作。
   * - 'strategy5'（阈值全仓）：不依赖网格，仅用两个触发价做「全仓 / 空仓」二态切换——空仓且收盘价 ≤ 买入触发价则全仓买入，
   *   持仓且收盘价 ≥ 卖出触发价则清仓卖出；成交价取当日收盘价。
   */
  gridStrategy?: 'strategy1' | 'strategy2' | 'strategy3' | 'strategy4' | 'strategy5';
}

/**
 * 网格仿真单笔操作记录
 */
export interface GridSimulationOperation {
  /** 交易日期 (YYYY-MM-DD) */
  date: string;
  /** 操作类型 */
  type: 'BUY' | 'SELL' | 'DIVIDEND';
  /** 成交价格 */
  price: number;
  /** 成交数量（股） */
  shares: number;
  /** 手续费（含印花税） */
  fee: number;
  /** 操作后现金 */
  cashAfter: number;
  /** 操作后持仓股数 */
  holdingAfter: number;
  /** 操作后持仓市值 */
  holdingValueAfter: number;
  /**
   * 是否为虚拟操作（仅占位、不影响现金与持仓）。
   * 当网格已空仓、价格继续沿原方向穿越多档时，本应"卖出"却无货可卖，
   * 此时记录一笔 virtual SELL 仅用来标注最近一次操作档位，供后续反向穿越触发真实买入。
   */
  virtual?: boolean;
}

/**
 * 蜡烛图形态编码（32 种形态的字符串字面量联合）
 * 新增形态时只需在此联合中追加字面量，并在 shared/patterns/ 对应子目录创建 detector 文件
 */
export type CandlestickPatternCode =
  // 单根形态 (9)
  | 'doji'
  | 'long_legged_doji'
  | 'gravestone_doji'
  | 'dragonfly_doji'
  | 'hammer'
  | 'hanging_man'
  | 'inverted_hammer'
  | 'shooting_star'
  | 'marubozu'
  // 两根形态 (10)
  | 'bullish_engulfing'
  | 'bearish_engulfing'
  | 'dark_cloud_cover'
  | 'piercing_pattern'
  | 'bullish_harami'
  | 'bearish_harami'
  | 'tweeter_top'
  | 'tweeter_bottom'
  | 'on_neck'
  | 'in_neck'
  // 三根及以上形态 (13)
  | 'morning_star'
  | 'evening_star'
  | 'bullish_abandoned_baby'
  | 'bearish_abandoned_baby'
  | 'three_white_soldiers'
  | 'three_black_crows'
  | 'deliberation'
  | 'rising_three_methods'
  | 'falling_three_methods'
  | 'thrusting'
  | 'belt_hold_confirmed'
  | 'separating_lines'
  | 'mat_hold';

/**
 * 形态方向
 * - bullish: 看涨信号
 * - bearish: 看跌信号
 * - warning: 转折预警（多空不明，需结合后续走势）
 */
export type PatternDirection = 'bullish' | 'bearish' | 'warning';

/**
 * 趋势方向（与现有 IndexDirection 解耦，专用于形态检测的趋势前提）
 */
export type TrendDirection = 'up' | 'down' | 'flat';

/**
 * 趋势上下文信息
 * 由 shared/patterns/_lib/trend.ts 计算
 */
export interface TrendInfo {
  /** 趋势方向 */
  direction: TrendDirection;
  /** 5 日均线值 */
  ma5: number;
  /** 10 日均线值 */
  ma10: number;
}

/**
 * 形态检测上下文
 * 形态末根 K 线位于 candles[index] 处
 */
export interface PatternContext {
  /** K 线数据（按交易日期升序） */
  candles: KlineData[];
  /** 当前检测位置（形态末根 K 线索引） */
  index: number;
  /** 该位置的趋势上下文 */
  trend: TrendInfo;
}

/**
 * 形态命中结果
 * 表示在某根 K 线位置上检测到某个形态
 */
export interface PatternHit {
  /** 形态编码 */
  code: CandlestickPatternCode;
  /** 形态中文名 */
  name: string;
  /** 形态方向 */
  direction: PatternDirection;
  /** 形态起始 K 线索引（含） */
  startIndex: number;
  /** 形态结束 K 线索引（含） */
  endIndex: number;
  /** 信号强度 0~1，越接近 1 越接近教科书标准 */
  strength: number;
  /** 触发时的趋势前提 */
  trendContext: TrendDirection;
}

/**
 * 单形态检测器函数签名
 * 命中返回 PatternHit，未命中返回 null
 */
export type PatternDetector = (ctx: PatternContext) => PatternHit | null;

/**
 * 形态所需的趋势前提
 * - up: 要求上涨趋势（典型用于看跌反转形态）
 * - down: 要求下跌趋势（典型用于看涨反转形态）
 * - any: 任意趋势（多用于十字星等转折预警）
 * - consistent: 形态方向需与趋势方向一致（持续类形态）
 */
export type RequiredTrend = 'up' | 'down' | 'any' | 'consistent';

/**
 * 形态定义
 * 描述一个完整形态的元信息与检测器
 */
export interface PatternDefinition {
  /** 形态编码（需与 CandlestickPatternCode 中某个字面量匹配） */
  code: CandlestickPatternCode;
  /** 形态中文名 */
  name: string;
  /** 形态包含的 K 线根数 */
  candleCount: 1 | 2 | 3 | 5;
  /** 形态方向 */
  direction: PatternDirection;
  /** 趋势前提 */
  requiredTrend: RequiredTrend;
  /** 形态检测器 */
  detector: PatternDetector;
  /** 形态说明（用于 UI 提示） */
  description: string;
}

/**
 * 网格仿真结果
 */
export interface GridSimulationResult {
  /** 操作历史 */
  operations: GridSimulationOperation[];
  /** 期末现金 */
  finalCash: number;
  /** 期末持仓股数 */
  finalHolding: number;
  /** 期末收盘价 */
  finalPrice: number;
  /** 期末总资产 */
  finalTotalAssets: number;
  /** 总收益 */
  totalProfit: number;
  /** 总收益率(%) */
  totalProfitRate: number;
  /** 年化收益率(%) - 按自然日口径 */
  annualizedReturn: number;
  /** 最大回撤(%) */
  maxDrawdown: number;
  /** 交易笔数 */
  tradeCount: number;
}

// ==================== 形态相似性分析 ====================

/** 检索范围：本股历史 / 全市场 */
export type SimilarityScope = 'stock' | 'market';

/** 前置趋势分档 */
export type TrendBucket = 'up' | 'down' | 'flat';

/** 波动率分档 */
export type VolatilityBucket = 'low' | 'mid' | 'high';

/** 量能分档 */
export type VolumeBucket = 'shrink' | 'normal' | 'expand';

/** 市场环境分档 */
export type MarketRegime = 'strong' | 'weak';

/** 同行业判定级别：一级行业相等 / 全路径相等 */
export type IndustryMatchLevel = 'primary' | 'full';

/** 形态相似性检索请求（除 stockCode 外全部可选，缺省值由主进程决定） */
export interface PatternSimilarityRequest {
  /** 请求标识，用于进度事件与取消；缺省时由主进程生成 */
  requestId?: string;
  /** 当前标的代码（6 位数字） */
  stockCode: string;
  /** 截止交易日（YYYY-MM-DD），默认最新交易日 */
  asOfDate?: string;
  /** 形态窗口长度（K 线根数），默认 20 */
  windowLength?: number;
  /** 检索范围，默认 market */
  scope?: SimilarityScope;
  /** 形状相似度硬门槛，默认 0.9（实测 0.6 在全市场会命中数十万条、区分度过低） */
  minShapeSimilarity?: number;
  /** 返回条数上限；默认 0 表示不截断（返回全部命中），>0 时显式截断 */
  topK?: number;
  /** 后续周期（交易日），默认 [1, 3, 5, 10, 20] */
  horizons?: number[];
  /** 历史检索起点（YYYY-MM-DD），默认不限 */
  rangeStart?: string;
  /** 是否纳入退市标的，默认 true */
  includeInactive?: boolean;
  /** 行业分组口径（只用于统计分组，不参与排序），默认 primary */
  industryMatchLevel?: IndustryMatchLevel;
}

/** 主进程解析缺省值后的请求（回显用，保证结果可复现） */
export interface ResolvedPatternSimilarityRequest {
  requestId: string;
  stockCode: string;
  asOfDate: string;
  windowLength: number;
  scope: SimilarityScope;
  minShapeSimilarity: number;
  topK: number;
  horizons: number[];
  rangeStart: string | null;
  includeInactive: boolean;
  industryMatchLevel: IndustryMatchLevel;
}

/** 命中片段的分层上下文 */
export interface PatternSimilarityHitContext {
  trend: TrendBucket;
  volatility: VolatilityBucket;
  volume: VolumeBucket;
  marketRegime: MarketRegime;
  /** 命中标的当前名称是否含 ST（按当前名称判定，非历史口径） */
  isSt: boolean;
}

/**
 * 单个周期的统计摘要
 *
 * 样本数小于门槛（10）时，结论性指标（mean/median/winRate/分位数/MFE/MAE）一律为 null，
 * 由 `insufficientSample` 标记，避免把个位数样本当成结论。
 */
export interface ForwardReturnSummary {
  horizon: number;
  sampleSize: number;
  mean: number | null;
  median: number | null;
  winRate: number | null;
  p10: number | null;
  p25: number | null;
  p75: number | null;
  p90: number | null;
  /** 最大有利偏移（相对片段末根收盘价的最高涨幅） */
  mfe: number | null;
  /** 最大不利偏移（相对片段末根收盘价的最低跌幅） */
  mae: number | null;
  /** MFE 出现在第几根 K 线（1 起） */
  mfeDay: number | null;
  /** MAE 出现在第几根 K 线（1 起） */
  maeDay: number | null;
  /** 样本数低于门槛，结论性指标不可用 */
  insufficientSample: boolean;
}

/** 命中片段 */
export interface SimilarityHit {
  stockCode: string;
  stockName: string | null;
  /** 形态窗口起始交易日 */
  startDate: string;
  /** 形态窗口结束交易日 */
  endDate: string;
  /** 相似度综合分 [0, 1]，不受行业加权影响 */
  score: number;
  /** 形状相关性 [0, 1] */
  shapeSimilarity: number;
  /** 幅度相对差 */
  amplitudeDiff: number;
  /** 波动率相对差 */
  volatilityDiff: number;
  /** 标的当前行业原文（可能为 null） */
  industry: string | null;
  /** 是否与当前标的同行业（只用于统计分组，不影响排序） */
  industryPeer: boolean;
  context: PatternSimilarityHitContext;
  /** 各 horizon 的后续累计收益，与请求 horizons 一一对应；数据不足为 null */
  forwardReturns: Array<number | null>;
  /** 归一化后续路径（固定 20 点），数据不足时为空数组 */
  path: number[];
  /** 该片段的最大有利偏移 */
  mfe: number | null;
  /** 该片段的最大不利偏移 */
  mae: number | null;
  /** MFE 出现于第几根 */
  mfeDay: number | null;
  /** MAE 出现于第几根 */
  maeDay: number | null;
}

/** 随机窗口基线 */
export interface BaselineStats {
  available: boolean;
  sampleSize: number;
  sampling: {
    method: 'deterministic-stride';
    perStockCap: number;
    seedRule: 'hash(stockCode)';
  };
  /** 全体基线样本的分布 */
  overall: ForwardReturnSummary[];
  /** 按前置趋势分档 */
  byTrend: Array<{ bucket: TrendBucket; stats: ForwardReturnSummary[] }>;
}

/** 命中样本与随机基线的对照 */
export interface BaselineComparison {
  bucket: 'overall' | TrendBucket;
  horizon: number;
  /** 命中样本中位数 */
  hitMedian: number | null;
  /** 基线中位数 */
  baselineMedian: number | null;
  /** 命中中位数 − 基线中位数 */
  medianDelta: number | null;
  /** 命中胜率 − 基线胜率 */
  winRateDelta: number | null;
  /** 命中中位数在基线分布中的经验百分位（0~100） */
  baselinePercentile: number | null;
}

/** 单组胜率与 Wilson 95% 置信区间 */
export interface PeerWinRateStats {
  sampleSize: number;
  winRate: number | null;
  ciLower: number | null;
  ciUpper: number | null;
}

/** 同行业 vs 非同行业的胜率对照（描述性统计，不做显著性检验） */
export interface IndustryPeerComparison {
  horizon: number;
  sameIndustry: PeerWinRateStats;
  otherIndustry: PeerWinRateStats;
  /** 同行业胜率 − 非同行业胜率；任一组样本不足时为 null */
  winRateDelta: number | null;
  /** 任一组样本数 < 10 */
  insufficientSample: boolean;
}

/** 形态相似性检索结果 */
export interface PatternSimilarityResult {
  request: ResolvedPatternSimilarityRequest;
  current: {
    stockCode: string;
    stockName: string | null;
    /** 当前标的行业原文 */
    industry: string | null;
    startDate: string;
    endDate: string;
    /** 窗口归一化序列（首项为 1） */
    closeSeries: number[];
  };
  /** 首页命中明细（按 score 降序，最多 HIT_PAGE_SIZE 条，path 为空数组，按需分页读取） */
  hits: SimilarityHit[];
  /** 截断（topK>0）前的命中总数；默认 topK=0 时即全部命中数 */
  totalHits: number;
  /** 首页大小，供页面判断是否需要「加载更多」 */
  hitPageSize: number;
  /** 命中集合的总体分布 */
  aggregate: ForwardReturnSummary[];
  /** 条件分层统计 */
  byCondition: Array<{
    dimension: 'trend' | 'volatility' | 'volume' | 'marketRegime';
    bucket: string;
    stats: ForwardReturnSummary[];
  }>;
  /** 同行业 vs 非同行业的胜率对照（D13） */
  industryComparison: IndustryPeerComparison[];
  baseline: BaselineStats;
  comparison: BaselineComparison[];
  diagnostics: {
    scannedStocks: number;
    scannedWindows: number;
    /** 复权因子缺失被剔除的标的数 */
    excludedNoFactor: number;
    /** 历史长度不足被剔除的标的数 */
    excludedInsufficientHistory: number;
    /** 候选池排除计数（只排除基金与北交所；不按 ST 过滤） */
    excludedFund: number;
    excludedBj: number;
    /** 随机基线样本数 */
    baselineSamples: number;
    /** 最终命中集的行业构成 */
    hitsSameIndustry: number;
    hitsOtherIndustry: number;
    hitsMissingIndustry: number;
    elapsedMs: number;
    truncated: boolean;
  };
  warnings: string[];
}

/** 检索进度事件（主进程推送） */
export interface PatternSimilarityProgress {
  requestId: string;
  phase: 'scan' | 'aggregate';
  processed: number;
  total: number;
  /** 0~100，单调不减 */
  percent: number;
}

/** 分页读取命中明细的查询 */
export interface PatternSimilarityHitsQuery {
  requestId: string;
  /** 起始偏移（0 起） */
  offset: number;
  /** 单页条数，1~200，默认 50 */
  limit?: number;
}

/** 分页读取命中明细的返回 */
export interface PatternSimilarityHitsPage {
  requestId: string;
  offset: number;
  /** 命中总数（与 run 返回一致） */
  total: number;
  /** 该页命中（附带后续路径） */
  items: SimilarityHit[];
}

/** 形态相似性分析 API（preload 暴露） */
export interface AnalysisAPI {
  runPatternSimilarity(request: PatternSimilarityRequest): Promise<PatternSimilarityResult>;
  /** 按偏移读取命中明细（路径在此时按需生成） */
  getHits(query: PatternSimilarityHitsQuery): Promise<PatternSimilarityHitsPage>;
  cancel(requestId: string): Promise<void>;
  onProgress(callback: (progress: PatternSimilarityProgress) => void): () => void;
}

declare global {
  interface Window {
    electronAPI: WindowAPI;
    configAPI: ConfigAPI;
    gridAPI: GridAPI;
    historicalTradeAPI: HistoricalTradeAPI;
    positionApi: PositionAPI;
    logApi: LogAPI;
    stockWatcherAPI: StockWatcherAPI;
    gridStrategyAPI: GridStrategyAPI;
    fundManagementAPI: FundManagementAPI;
    klineAPI: KlineAPI;
    analysisAPI: AnalysisAPI;
  }
}

