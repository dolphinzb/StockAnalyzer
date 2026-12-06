## 1. 指标计算层

- [x] 1.1 新建 `shared/indicators/ema.ts`，导出 `computeEMA(values, period)`：`α = 2/(n+1)`，首个有效值为种子，`null` 处重置状态
- [x] 1.2 新建 `shared/indicators/macd.ts`，导出 `computeMACD(closes, { fast, slow, signal })` 返回 `{ dif, dea, hist }`，`hist = 2 × (dif − dea)`
- [x] 1.3 新建 `shared/indicators/kdj.ts`，导出 `computeKDJ(klines, { period, kPeriod, dPeriod })` 返回 `{ k, d, j }`，分母为 0 时 RSV 取 0，K/D 初值 50
- [x] 1.4 新建 `shared/indicators/rsi.ts`，导出 `computeRSI(closes, periods)` 按 Wilder 平滑返回每个周期的等长序列
- [x] 1.5 新建 `shared/indicators/boll.ts`，导出 `computeBOLL(closes, { period, multiplier })` 返回 `{ mid, upper, lower }`，STD 用总体标准差
- [x] 1.6 新建 `shared/indicators/index.ts` 统一导出，并提供 `computeIndicatorSeries(bars, config)`：只计算启用项，输出按指标分组的序列集合
- [x] 1.7 新增 `tests/unit/indicators/ema.test.ts` / `macd.test.ts` / `kdj.test.ts` / `rsi.test.ts` / `boll.test.ts`：手算基准（EMA `[10,11,12]/2`、MACD 柱两倍差、KDJ 分母为 0、RSI 首值/双零、BOLL `[1,2,3]/3/2`）、预热期为 `null`、断点重置、非法参数返回全 `null`

## 2. 配置模型与迁移

- [x] 2.1 `shared/types/index.ts`：新增 `SubIndicatorType`、`IndicatorsConfig`、`DEFAULT_INDICATORS_CONFIG`；`AppConfig.ma` 替换为 `AppConfig.indicators`
- [x] 2.2 `electron/database.ts`：`DEFAULT_CONFIG` 改用 `DEFAULT_INDICATORS_CONFIG`；`mergeWithDefaultConfig` 支持 `indicators`，并在其缺失时用旧 `ma.lines` 迁移，逐字段范围校验与副图 ≤2 校验
- [x] 2.3 `electron/ipcValidation.ts`：`appConfigValidator` 的 `ma` 段替换为 `indicators` schema（MACD/KDJ/RSI/BOLL 范围、RSI 周期唯一、`fast < slow`、`subPanes ≤ 2` 且不重复）
- [x] 2.4 `src/composables/useConfig.ts`：`DEFAULT_CONFIG` 适配新结构，移除 `ma` 字段
- [x] 2.5 更新 `tests/unit/configAndPagination.test.ts`：旧 `ma.lines` 迁移、新旧并存以 `indicators` 为准、坏值回落默认、副图超限裁剪；更新 `tests/unit/ipcValidation.test.ts` 与 `tests/unit/ipcChannelContracts.test.ts` 的 `config:set` 合法/非法样例

## 3. 共享指标配置状态

- [x] 3.1 新建 `src/composables/useIndicatorConfig.ts`：模块级共享状态、`ensureConfigLoaded`、`saveIndicators`（乐观更新 + 失败回滚）、`resetToDefault`、`toggleMaLine`、`removeSubPane`、`addSubPane`（超限拒绝并给出错误文案）、`validateIndicatorsConfig`
- [x] 3.2 `src/composables/useMaIndicator.ts` 收口到 `useIndicatorConfig` 的 MA 子集视图，保持 `lines` / `series` / `toggleLine` / `saveLines` 等既有对外签名不变，并补充 `config` / `saveIndicators`；`__resetMaIndicatorStateForTests` 与 `__setMaLinesForTests` 保持可用
- [x] 3.3 指标配置校验与副图增删逻辑由 `validateIndicatorsConfig` + `useIndicatorConfig` 覆盖（超限拒绝、保存失败回滚路径），既有 MA 相关单测保持通过

## 4. 图表布局窗格化

- [x] 4.1 `src/composables/useKlineChart.ts` 新增并导出 `computeLayout(height, subPaneCount)`：无副图走 70/20/10（旧值），有副图按 6 : 1.2 : 2.4… 权重分配，日期轴固定 30px
- [x] 4.2 `drawChart` / `drawGrid` / `drawVolume` / `drawAxisLabels` / `checkKlineHit` / `onWheel` / `scrollToIndex` 全部改用 `computeLayout` 结果，删除对 `CANDLE_AREA_RATIO` 等常量的直接依赖
- [x] 4.3 新增 `setIndicators(config, series)` 与兼容入口 `setMaSeries(series)`；未调用时图表行为与改造前一致
- [x] 4.4 新增 `tests/unit/indicators/klineLayout.test.ts`：0/1/2 副图三种布局的高度分配、日期轴固定、区域不重叠、副图数量裁剪到 2
- [x] 4.5 回归 `tests/unit/klineChartPatternMarker.test.ts` 与全量单测：布局比例、标注位置、悬停交互无变化（673 个用例通过）

## 5. 指标绘制

- [x] 5.1 主图叠加：`drawBollLines`（三线 + 上下轨之间半透明填充带）；价格轴范围纳入可见 BOLL 值
- [x] 5.2 副图通用绘制：窗格分隔线、右侧纵轴刻度、图例占位、`null` 断笔；无有效值时显示 `—` 占位
- [x] 5.3 MACD 窗格：0 轴基准、`HIST` 正负分色柱、`DIF`/`DEA` 两线
- [x] 5.4 KDJ 与 RSI 窗格：固定 0~100 纵轴、20/50/80 虚线参考线、按配置条数绘线
- [x] 5.5 图例分区：主图图例（MA 各线 + BOLL）与各副图窗格图例，显示悬停 K 线（无悬停取可见最后一根）的值，精度按规格（价格精度 / 副图 2 位）
- [x] 5.6 图例交互：主图 MA 项切换可见性并持久化；副图图例项点击移出该副图并重排布局

## 6. 共享组件抽取与宿主切换

- [x] 6.1 新建 `src/components/KlineChartPanel.vue`：props（`klines`、`period`、`stockCode`、`heightMode`、`showTradeMarkers`、`showPatternMarkers`、`patternHits`、`trades`），内部持有 canvas、tooltip DOM、图例、指标设置入口与指标计算
- [x] 6.2 新建 `src/components/IndicatorSettingsDialog.vue`：主图分区（MA 线条编辑 + BOLL 参数）、副图分区（MACD/KDJ/RSI 参数 + 副图勾选 ≤2）、恢复默认；复用 Modal 与既有错误/保存中状态
- [x] 6.3 `src/views/MarketKlineView.vue` 改用 `KlineChartPanel`（关闭交易与形态标注、自适应高度），删除本地 canvas/tooltip/`MaLegend`/`MaSettingsDialog` 接线
- [x] 6.4 `src/components/KlineChartDialog.vue` 改用 `KlineChartPanel`（交易标注开启、形态标注关闭、固定 450px），保留周期/复权切换与空状态文案
- [x] 6.5 删除 `src/components/MaSettingsDialog.vue`；`MaLegend.vue` 保留给未迁移的形态扫描页，全仓确认无残留 `MaSettingsDialog` 引用
- [x] 6.6 `KlineTooltipInfo` 的 `maValues` 改为通用 `indicatorValues`（label/color/value/precision）：tooltip 只承载可见主图叠加指标值，副图值走图例；两宿主与形态扫描页模板同步更新
- [x] 6.7 自选股 K 线弹窗放宽：`width="94%"`、`max-width="1120px"`（原为组件默认 90% / 600px），图表高度仍保留 450px

## 7. 验证与回归

- [x] 7.1 `npx vue-tsc --noEmit` 类型检查通过
- [x] 7.2 `npm test` 全部通过（86 个文件 / 673 个用例，含新增指标与布局单测）
- [x] 7.3 `npm run lint` 无新增错误（仅存量 2 个 error：`electron/index.ts` 的 `loadDevServer`、`marketSuspensionService.ts` 的 `getLatestTradeDate`）
- [x] 7.4 手工回归 K 线查看页：指标开关/参数保存/持久化、1 个与 2 个副图布局、缩放平移、悬停 tooltip 与图例联动、空数据与查询失败态
- [x] 7.5 手工回归自选股 K 线弹窗：交易标注与 tooltip 正常、无形态标注、副图与页面表现一致、450px 高度不被撑破
- [x] 7.6 手工确认形态扫描页布局与形态标注未变化
