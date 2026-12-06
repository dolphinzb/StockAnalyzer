## Context

现有 K 线渲染分三层：

- `shared/indicators/ma.ts`：纯函数 `computeMA` / `computeMaSeries`，返回与收盘价等长、缺失处为 `null` 的序列。
- `src/composables/useMaIndicator.ts`：读取 `AppConfig.ma`、校验线条、保存失败回滚、模块级共享状态（`sharedLines`）。
- `src/composables/useKlineChart.ts`：Canvas 绘制，`CHART_CONFIG` 写死 `CANDLE_AREA_RATIO 0.7 / VOLUME_AREA_RATIO 0.2 / DATE_AREA_RATIO 0.1`；`setMaSeries()` 注入序列，`drawMaLine()` 遇 `null` 断笔，价格轴把可见 MA 值纳入 min/max。

三个消费方：`MarketKlineView.vue`（页面）、`KlineChartDialog.vue`（自选股弹窗）、`PatternScanView.vue`（形态扫描）。前两者只是「复用了 composable 与 MA 组件」，Canvas 元素、tooltip DOM、图例接线各写一份；第三个只有 canvas + 形态标注，无 tooltip DOM。

约束：
- 自选股弹窗与页面数据来源不同（`klineAPI.getChartData` vs `marketDataAPI.queryKline`），但都归一到 `KlineData[]`，渲染层输入一致。
- 形态标注只在日线渲染，且仅 `PatternScanView` 使用；交易标注仅 `KlineChartDialog` 使用。
- `AppConfig` 经 `config:set` 由主进程 `ipcValidation` 做运行时校验后落库，DB 读取再由 `mergeWithDefaultConfig` 逐字段兜底，两处都要覆盖新结构。
- 全历史一次加载（可达数千根），指标计算必须 O(n) 且只在数据/参数变化时执行。

## Goals / Non-Goals

**Goals:**
- 补齐 BOLL（主图叠加）与 MACD/KDJ/RSI（副图），参数可配置、持久化、双端校验。
- 图表布局支持 0~2 个副图窗格，副图各自独立纵轴；无副图时与现状完全一致。
- 两个宿主共用同一图表组件与同一指标设置弹窗，行为一致。
- 计算口径逐条固化并配单测，避免不同实现数值打架。

**Non-Goals:**
- 不迁移 `PatternScanView` 到共享组件（保持直接使用 `useKlineChart`），只保证不改其渲染结果。
- 不支持 OBV/DMI/SAR/筹码分布等指标，不做副图超过 2 个的布局。
- 不做指标参数预设方案切换、不做参数导入导出。
- 不改变数据来源、复权口径、周期切换与价格回退。

## Decisions

### D1 抽出 `KlineChartPanel.vue`，两个宿主只保留数据与状态壳

组件负责：Canvas 绘制（蜡烛、成交量、主图叠加指标、副图、坐标轴）、缩放/平移、悬停命中与 tooltip 弹出、指标图例、指标设置弹窗、指标计算触发。

宿主负责：数据获取与竞态、加载中/空数据/错误态、周期与复权控件、证券搜索（页面）、标注数据准备。

标注归属：K 线查看页现有实现不显示任何标注（既无交易标注也无形态标注），弹窗只显示交易标注；组件保留两个开关，页面两者均关闭，弹窗仅开启交易标注。

```ts
// KlineChartPanel.vue（示意）
props: {
  klines: KlineData[];
  period: KlinePeriod;
  stockCode: string;
  heightMode: 'auto' | 'fixed';   // fixed 用于弹窗，保留 450px
  showTradeMarkers: boolean;      // 弹窗 true
  showPatternMarkers: boolean;    // 页面 true
  patternHits?: PatternHit[];
  trades?: TradeRecord[];
}
```

理由：现状两份约 100 行的重复模板（tooltip、legend、设置弹窗接线）会随指标数量线性膨胀；组件级复用才能保证两宿主行为不漂移。

替代方案：只把 tooltip 抽成子组件。被否——副图窗格、图例分区、设置入口同样重复，只抽 tooltip 解决不了主要重复。

### D2 布局按权重窗格化，无副图路径严格回到旧比例

`useKlineChart` 内新增 `computeLayout(subPaneCount)`，返回主图/成交量/每个副图/日期轴的高度与 top 偏移，供绘制、坐标轴、命中检测共用（与现有 `getVisibleWindow()` 同样「一份计算多处使用」）。

权重：
- 无副图：主图 7、成交量 2、日期轴占 10% 高度（等价于现有 70/20/10，仅把日期轴从比例改为既有常量行为，保持像素一致）。
- 有副图：主图 6、成交量 1.2、每个副图 2.4，日期轴仍固定 30px。

得到 1 个副图约 62.5% / 12.5% / 25%，2 个副图约 50% / 10% / 20% / 20%，接近行情软件观感。

理由：把日期轴高度先扣掉再按权重分剩余高度，避免副图越多日期轴越薄；权重是纯函数，可单测。

替代方案：每个副图固定像素高度。被否——窗口高度差异大（页面自适应 vs 弹窗 450px），固定像素会把主图压没。

### D3 配置结构改为 `AppConfig.indicators`，读取时迁移旧 `ma`

```ts
export type SubIndicatorType = 'macd' | 'kdj' | 'rsi';

export interface IndicatorsConfig {
  ma: MaConfig;                                   // 沿用 lines: {period,color,visible}[]
  boll: { visible: boolean; period: number; multiplier: number; colors: { mid: string; band: string } };
  macd: { fast: number; slow: number; signal: number; colors: { dif: string; dea: string; histUp: string; histDown: string } };
  kdj: { period: number; kPeriod: number; dPeriod: number; colors: { k: string; d: string; j: string } };
  rsi: { periods: number[]; colors: string[] };   // 1~3 条，与 colors 等长
  subPanes: SubIndicatorType[];                   // 0~2 项，顺序即窗格顺序
  version: 1;
}
```

- 副图是否显示由 `subPanes` 唯一定义，副图指标不再有 `visible` 字段，避免「visible 与窗格列表打架」的二义状态。
- `AppConfig.ma` 删除（**BREAKING**，仅 preload 内部消费）：`mergeWithDefaultConfig` 在 `raw.indicators` 缺失时用 `raw.ma.lines` 生成 `indicators.ma`；两者都有时以 `indicators` 为准。
- 默认值：MA 沿用 5/10/20/60 全可见；`boll.visible=false`、`boll.period=20`、`multiplier=2`；`macd=12/26/9`；`kdj=9/3/3`；`rsi.periods=[6,12,24]`；`subPanes=['macd']`。
- 写路径只写 `indicators`，不再写 `ma`。

校验（前端 `useIndicatorConfig` 与主进程 `ipcValidation` 同规则，双端各一份实现）：
- MACD：`fast 2..200`、`slow 3..300`、`signal 2..100`，且 `fast < slow`。
- KDJ：`period 2..200`、`kPeriod 2..100`、`dPeriod 2..100`。
- RSI：`periods` 1~3 项、`2..250` 整数、互不重复，`colors` 长度相同。
- BOLL：`period 2..250`、`multiplier 0.1..5`。
- `subPanes` ≤2 项且互不重复。

### D4 计算口径：按国内行情软件（通达信系）口径固化

`shared/indicators/` 下全部为纯函数，输入 `ReadonlyArray<number | null>`（或 OHLC 对象），输出与输入等长、缺失处为 `null` 的序列。

- **EMA**：`α = 2/(n+1)`，以首个有效值为种子，之后 `e = α·x + (1−α)·e_prev`。因此不含「预热期」，首根有效 K 线即有值。与 TA-Lib 的 SMA 种子口径在前 20~30 根有微小差异，之后收敛。
- **MACD**：`DIF = EMA(close, fast) − EMA(close, slow)`；`DEA = EMA(DIF, signal)`，以首个有效 DIF 为种子；`HIST = 2 × (DIF − DEA)`（国内软件惯例，柱值等于 2 倍差）。
- **KDJ**：`RSV = (C − LLV(Low, n)) / (HHV(High, n) − LLV(Low, n)) × 100`，分母为 0 时 RSV 取 `0`；`K = 2/3·K_prev + 1/3·RSV`、`D = 2/3·D_prev + 1/3·K`、`J = 3K − 2D`；`K/D` 初值 `50`，从第 n 根起输出。
- **RSI**：Wilder 平滑。首个值在第 n 根，用前 n 根涨跌的简单平均作初值；之后 `avg = (avg_prev×(n−1) + current)/n`；`RSI = 100 − 100/(1+avgGain/avgLoss)`；`avgLoss = 0 且 avgGain > 0` 时为 `100`，两者都为 `0` 时为 `50`。
- **BOLL**：`MID = MA(close, n)`；`STD` 为该窗口 n 个有效收盘价的总体标准差（除以 n）；`UP = MID + k·STD`、`LOW = MID − k·STD`。窗口内有效收盘价不足 n 时为 `null`（与 `computeMA` 的窗口语义一致）。

理由：用户会拿本应用与同花顺/东财对照，口径必须写死并配手算基准单测，否则「看起来差不多」会被当成 bug。

替代方案：采用 TA-Lib 口径（EMA 用 SMA 种子）。被否——与国内软件前段数值不一致，容易产生无效 bug 报告。

### D5 `null` 与断点语义统一为「断点重置递推状态」

所有递推指标（EMA/MACD/KDJ/RSI）在遇到 `null` / `NaN` / `Infinity` 时**重置内部状态**，断点后重新按「首个有效值」初始化（EMA 重新取种子、KDJ 的 K/D 回 50）。非递推指标（MA/BOLL）沿用现有「窗口内有效值不足 period 则为 `null`」。

理由：K 线缺失/停牌时，跨断点沿用旧状态会把脏值扩散到之后全部序列；重置后与行情软件重新计算的行为一致，也更易测试。

### D6 副图渲染与纵轴

- 通用：窗格顶部细分隔线、左侧图例、右侧纵轴刻度；线遇 `null` 断笔（复用 `drawMaLine` 的钢笔状态机）。
- MACD：纵轴以 0 为基准对称取可见范围；HIST 柱正/负分色（涨红跌绿），DIF/DEA 两条线。
- KDJ / RSI：纵轴固定 `0~100`，画 `20/50/80` 三条虚线参考线；KDJ 三条线（K/D/J），RSI 每周期一条线。
- 副图不参与主图价格轴范围计算。

### D7 指标值放在图例，tooltip 只承载主图叠加值

图例分区：主图图例（MA 各线 + BOLL 三值）、每个副图各自窗格内的图例。图例的「当前值」取悬停 K 线，无悬停时取可见窗口最后一根，缺失显示 `—`。

K 线 tooltip 只追加**可见主图叠加指标**（MA/BOLL）行，不追加 MACD/KDJ/RSI 行。

理由：一根 K 线的副图指标有 3~6 个数值，塞进 tooltip 会变成十几行且随副图变化抖动；行情软件也是把副图值放在窗格图例里。

### D8 `PatternScanView` 不迁移，但共享布局改动

形态扫描页继续 `useKlineChart` + `useMaIndicator`。因为 `subPanes` 默认配置只作用于页面与弹窗组件，扫描页不传副图 → `computeLayout(0)` 走旧比例分支，渲染结果与现状一致。

`useMaIndicator` 内部改为读 `indicators.ma`（对外 API 与返回值不变），扫描页无需改动。

### D9 指标设置弹窗单入口，双端校验

`IndicatorSettingsDialog.vue` 分区：主图（MA 线条编辑 + BOLL 参数）、副图（MACD/KDJ/RSI 参数 + 副图勾选，≤2）、恢复默认。保存走 `useIndicatorConfig`：乐观更新 → 失败回滚并展示错误（沿用 `useMaIndicator.saveLines` 现有模式）。

前端校验用于即时提示，主进程 `ipcValidation` 为最终防线，避免手工改库或旧版本写入脏配置。

### D10 计算时机与性能

- 指标序列在「K 线变化 / 指标参数变化 / 周期复权切换」时重算，绘制只做可见窗口切片，**不在每帧重算**。
- 只计算启用项（`subPanes` 中的副图 + `boll.visible` 的 BOLL + MA）。
- 计算为纯函数、无 IO、无模块级可变状态（`useIndicatorConfig` 承担状态）。

## Risks / Trade-offs

- **布局重构影响既有交互** → 无副图路径保持旧比例，`getVisibleWindow`/命中检测与绘制共用同一布局结果；以现有 `klineChartPatternMarker`、缩放相关单测与扫描页目视回归兜底。
- **EMA 种子口径与部分第三方软件不一致** → 规格写死通达信口径并注明与 TA-Lib 的前段差异，避免被当 bug 修。
- **配置结构 BREAKING** → 仅 preload 内部消费，无外部调用方；读取兼容旧 `ma`，回滚旧版本时旧代码会忽略 `indicators` 并回落默认 MA（可接受，新字段丢失但不崩溃）。
- **副图数量上限 2** → 上限内主图占比不低于 50%；超过 2 个的需求需另立 change 重新设计布局。
- **KDJ 分母为 0 取 RSV=0 会产生跳变** → 仅出现在一字板/停牌复牌等极端 K 线，与主流软件一致，接受。
- **`MaSettingsDialog` / `MaLegend` 删除** → 能力并入新组件；若后续需要单独均线弹窗，从 `IndicatorSettingsDialog` 拆分而不是恢复旧组件。

## Migration Plan

1. 计算层：`shared/indicators/*` + 单测，不触碰 UI。
2. 配置层：`shared/types` 类型与默认值、`mergeWithDefaultConfig` 迁移、`ipcValidation` schema、`useConfig` 默认值；同步更新配置相关单测。
3. 布局层：`useKlineChart` 窗格化，先保证 0 副图渲染不变（回归）。
4. 绘制层：主图 BOLL、副图通用绘制 + MACD/KDJ/RSI、图例分区、tooltip 指标行。
5. 组件层：`useIndicatorConfig`、`KlineChartPanel.vue`、`IndicatorSettingsDialog.vue`；两宿主切换并删除 `MaLegend` / `MaSettingsDialog`。
6. 全量验证：类型检查、单测、lint，手工回归两宿主。

回滚：代码整体回退即可。配置文件新增的 `indicators` 段在旧版本被忽略，旧版本仍按 `ma`（已不存在）回落默认 MA，不崩溃。

## Open Questions

- MA 线条上限是否保持 8 条（当前实现与校验均为 8）？本 change 保持不变。
- 副图默认是否只开 MACD？本 change 取 `subPanes=['macd']`，KDJ/RSI 默认关闭。
- 是否需要为指标参数提供「恢复默认」入口？本 change 纳入设置弹窗（见 D9）。
