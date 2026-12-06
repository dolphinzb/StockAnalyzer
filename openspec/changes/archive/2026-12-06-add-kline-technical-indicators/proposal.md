## Why

K 线页与自选股 K 线弹窗目前只有 MA，且两个宿主各自复制了一份 Canvas、tooltip、图例与设置接线（`MarketKlineView.vue`、`KlineChartDialog.vue` 各约 100 行重复模板）。要继续加指标，重复会翻倍；同时副图指标（MACD/KDJ/RSI）需要独立的窗格布局，现有写死的「主图 70% / 成交量 20% / 日期轴 10%」无法承载。

本次把图表收敛为单一共享组件，并一次性补齐主图叠加（BOLL）与副图（MACD/KDJ/RSI）指标，参数可配置并持久化。

## What Changes

- 新增主图叠加指标 BOLL（中轨 + 上轨 + 下轨 + 带宽填充）。
- 新增副图指标 MACD、KDJ、RSI，副图最多 2 个，布局参考行情软件（主图在上、成交量次之、副图在下，各自独立纵轴）。
- 指标参数可配置并持久化：MACD `fast/slow/signal`、KDJ `9/3/3`、RSI 多周期（1~3 条）、BOLL `period/multiplier`、MA 多条天数（沿用 1~8 条）。
- 抽出共享组件 `KlineChartPanel.vue`，`MarketKlineView.vue` 与 `KlineChartDialog.vue` 均改为使用它；交易标注（B/S/D）与形态标注（▲/▼/◆）由属性显式开关。
- 抽出统一指标设置弹窗 `IndicatorSettingsDialog.vue`，替代现有仅支持 MA 的 `MaSettingsDialog.vue`。
- **BREAKING**（内部契约）`AppConfig.ma` 被 `AppConfig.indicators` 取代；读取旧配置时把 `ma.lines` 迁移为 `indicators.ma`，不丢失已保存的线条。
- K 线 tooltip 增加可见主图叠加指标（MA/BOLL）值；副图指标值放在图例中，不进入 tooltip。
- 图表布局改为按窗格数量动态计算；无副图时严格保持现有 7:2:1 比例，形态扫描页渲染结果不变。

## Capabilities

### New Capabilities

- `kline-technical-indicators`: 指标的覆盖范围与槽位、参数配置与校验、计算口径（EMA/MACD/KDJ/RSI/BOLL）、主图叠加与副图窗格绘制、图例与精度、旧 MA 配置迁移。
- `kline-chart-panel`: 共享 K 线图表组件的职责边界与契约：宿主与组件分工、交易/形态标注开关、高度模式、指标设置单入口、两宿主行为一致。

### Modified Capabilities

- `market-kline-view`: 图表区域由共享组件渲染并包含指标窗格；tooltip 内容明确为 OHLC + 涨跌 + 可见主图叠加指标值，明确不展示副图指标值。
- `kline-hover-tooltip`: tooltip 增加可见主图叠加指标值行，并补充指标值的精度规则。

## Impact

**渲染层（新增）**
- `src/components/KlineChartPanel.vue`：共享图表组件（Canvas 绘制、缩放平移、命中与 tooltip、图例、指标设置入口）。
- `src/components/IndicatorSettingsDialog.vue`：MA/BOLL/MACD/KDJ/RSI 参数与副图选择（≤2）。
- `src/composables/useIndicatorConfig.ts`：读取/校验/保存/失败回滚/跨组件共享的指标配置状态。
- `shared/indicators/{ema,macd,kdj,rsi,boll}.ts`、`shared/indicators/index.ts`。

**渲染层（改造）**
- `src/composables/useKlineChart.ts`：布局窗格化（`computeLayout`）、副图绘制与纵轴、主图叠加指标、tooltip 指标值行、`setIndicatorSeries`。
- `src/views/MarketKlineView.vue`、`src/components/KlineChartDialog.vue`：改用 `KlineChartPanel`，删除各自的 canvas/tooltip/图例模板。
- `src/composables/useMaIndicator.ts`：改为 `useIndicatorConfig` 的 MA 子集视图。
- `src/components/MaLegend.vue`、`src/components/MaSettingsDialog.vue`：能力并入新组件后删除。

**契约与主进程**
- `shared/types/index.ts`：`IndicatorsConfig` 及相关类型、`DEFAULT_INDICATORS_CONFIG`、`AppConfig.indicators`。
- `electron/database.ts`：`DEFAULT_CONFIG` / `mergeWithDefaultConfig` 支持 `indicators`，并兼容旧 `ma` 段。
- `electron/ipcValidation.ts`：`config:set` 的 `indicators` schema（范围约束、天数/周期唯一、`fast < slow`、副图 ≤2）。
- `src/composables/useConfig.ts`：默认配置适配新结构。

**不受影响**
- `src/views/PatternScanView.vue` 继续直接使用 `useKlineChart`，本变更不迁移它，也不改变其渲染与交互。
- 数据来源、周期/复权切换、缩放平移、涨跌字段读取等既有语义不变。

**非目标**
- 不引入除 MA/BOLL/MACD/KDJ/RSI 之外的指标（OBV、DMI、SAR 等留待后续）。
- 不做指标参数的服务端/云端同步，不做多套参数预设。
- 不改变 K 线数据获取通道与复权口径。
