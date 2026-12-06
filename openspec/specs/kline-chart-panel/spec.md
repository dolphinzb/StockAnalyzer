# kline-chart-panel Specification

## Purpose
TBD - created by archiving change add-kline-technical-indicators. Update Purpose after archive.
## Requirements
### Requirement: 单一共享图表组件

K 线图表 MUST 由唯一组件 `KlineChartPanel.vue` 渲染。`MarketKlineView.vue`（K 线查看页）与 `KlineChartDialog.vue`（自选股 K 线弹窗）MUST 通过该组件渲染图表，MUST NOT 各自重复实现 Canvas 元素、tooltip DOM、指标图例或指标设置入口。

#### Scenario: 两个宿主使用同一组件

- **WHEN** 检查 K 线查看页与自选股 K 线弹窗的模板
- **THEN** 两处均只通过 `KlineChartPanel` 渲染图表，模板中不出现 `canvas` 元素或 K 线 tooltip 的复制实现

#### Scenario: 图表能力同步

- **WHEN** 在自选股 K 线弹窗中使用滚轮缩放、拖动平移、悬停 tooltip 与指标切换
- **THEN** 这些行为与 K 线查看页完全一致（同一实现），不存在两处表现不同的情况

### Requirement: 宿主与组件的职责划分

`KlineChartPanel` MUST 负责：Canvas 绘制（蜡烛图、成交量、主图叠加指标、副图、坐标轴）、滚轮缩放与拖动平移、悬停命中与 tooltip 弹出、指标图例、指标设置弹窗、指标序列计算触发。

宿主 MUST 负责：K 线数据获取与请求竞态处理、加载中/空数据/查询失败三种状态、周期与复权切换控件、证券搜索（仅 K 线查看页）、交易标注与形态标注的数据准备。

#### Scenario: 空数据由宿主呈现

- **WHEN** 宿主查询返回空数组
- **THEN** 宿主展示自身空状态文案且不渲染图表组件，不出现图表内空窗格

#### Scenario: 加载中由宿主呈现

- **WHEN** 宿主正在请求 K 线数据
- **THEN** 宿主展示加载中状态，图表组件不显示上一份数据的残留图例

### Requirement: 标注能力的显式开关

组件 SHALL 通过属性显式控制交易标注（B/S/D）与形态标注（▲/▼/◆）的启用。未启用的标注 MUST NOT 参与绘制、悬停命中或 tooltip 优先级判断。

本变更中 K 线查看页 MUST 关闭交易标注与形态标注（与其既有表现一致）；自选股 K 线弹窗 MUST 启用交易标注并关闭形态标注。

#### Scenario: 页面不显示标注

- **WHEN** 在 K 线查看页悬停任意蜡烛
- **THEN** 不出现 B/S/D 标注与形态标注（▲/▼/◆）及其 tooltip，只显示 K 线数据 tooltip

#### Scenario: 弹窗无形态标注

- **WHEN** 在自选股 K 线弹窗悬停任意蜡烛
- **THEN** 不出现形态标注及其 tooltip，B/S/D 标注正常显示与命中

### Requirement: 图表高度模式

组件 SHALL 支持两种高度模式：自适应（撑满父容器）与固定高度。K 线查看页 MUST 使用自适应模式；自选股 K 线弹窗 MUST 使用固定高度模式并保持既有 450 像素高度。

新增副图 MUST NOT 使图表超出容器、覆盖宿主控件或压缩日期轴至不可读。

#### Scenario: 弹窗高度不变

- **WHEN** 在自选股 K 线弹窗中开启两个副图
- **THEN** 图表整体高度仍为 450 像素，主图、成交量、两个副图与日期轴在该高度内重新分配

#### Scenario: 页面自适应

- **WHEN** 用户调整窗口大小或侧边栏布局导致页面内容区变高
- **THEN** 图表随之伸缩，日期轴与副图保持可读高度

### Requirement: 指标设置弹窗单入口

指标参数编辑 MUST 由唯一弹窗组件 `IndicatorSettingsDialog.vue` 承担，MA/BOLL/MACD/KDJ/RSI 参数与副图选择 MUST 在同一弹窗内分区呈现。两个宿主 MUST 使用同一弹窗，MUST NOT 各自维护指标参数编辑界面。

指标配置 MUST 由共享状态统一读写并持久化，MUST NOT 各宿主各存一份。

#### Scenario: 弹窗与页面共享配置

- **WHEN** 用户在自选股 K 线弹窗中修改 BOLL 参数并保存
- **THEN** 打开 K 线查看页后 BOLL 使用同一参数，无需再次设置

#### Scenario: 设置入口唯一

- **WHEN** 用户点击任一宿主的指标设置入口
- **THEN** 打开的均为同一指标设置弹窗，包含主图（MA/BOLL）与副图（MACD/KDJ/RSI、副图选择）分区

### Requirement: 形态扫描页不受影响

`PatternScanView` MUST 继续直接使用 `useKlineChart` 组合式函数渲染图表，本能力 MUST NOT 要求其改用 `KlineChartPanel`。

在未配置副图的情况下，形态扫描页的蜡烛图、成交量、日期轴布局与形态标注渲染 MUST 与本变更前一致。

#### Scenario: 扫描页渲染不变

- **WHEN** 打开形态扫描页并完成一次形态识别
- **THEN** 布局比例、形态标注位置与悬停交互与变更前一致，页面不显示指标图例与副图窗格

