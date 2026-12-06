## MODIFIED Requirements

### Requirement: 页面展示 K 线图并复用既有交互

页面 SHALL 使用共享图表组件 `KlineChartPanel` 在 Canvas 上绘制蜡烛图、成交量、主图叠加指标（MA/BOLL）与副图指标（最多 2 个），并 MUST 支持滚轮缩放、鼠标拖动平移与悬停 tooltip。

Tooltip 字段 MUST 为日期、开盘价、收盘价、最高价、最低价、涨跌额、涨跌幅，以及当前可见的主图叠加指标值（MA/BOLL）；不展示成交量、成交额、换手率或振幅；副图指标值（MACD/KDJ/RSI）MUST NOT 出现在 tooltip 中，只通过副图窗格图例展示。

页面 MUST 关闭交易标注与形态标注，与其既有表现一致。

#### Scenario: 滚轮缩放

- **WHEN** 用户在图表 Canvas 上滚动鼠标滚轮
- **THEN** 系统以鼠标位置为中心调整可见 K 线数量，阻止页面默认滚动

#### Scenario: 拖动平移

- **WHEN** 用户按住鼠标左键左右拖动图表
- **THEN** 系统按拖动距离平移可见历史区间，拖动期间不显示 tooltip

#### Scenario: 悬停查看 K 线数据

- **WHEN** 用户悬停在某根蜡烛上
- **THEN** 系统弹出该交易日日期、开高低收、涨跌额与涨跌幅；任一字段为 `null` 时对应涨跌项显示 `—`

#### Scenario: 价格精度与涨跌着色

- **WHEN** 页面渲染股票或基金的 tooltip 数值
- **THEN** 价格与涨跌额按证券代码决定小数位数（基金 3 位、股票 2 位），涨跌额与涨跌幅带符号并按涨红跌绿着色

#### Scenario: tooltip 展示主图叠加指标值

- **WHEN** 页面已开启 MA5/MA10 与 BOLL，用户悬停某根蜡烛
- **THEN** tooltip 在该 K 线基础字段之后追加 MA5、MA10 与 BOLL 上轨/中轨/下轨数值，按各自配置颜色显示，值为 `null` 的项显示 `—`

#### Scenario: tooltip 不展示副图指标值

- **WHEN** 页面副图显示 MACD 与 KDJ，用户悬停某根蜡烛
- **THEN** tooltip 中不出现 DIF、DEA、HIST、K、D、J 任何一项，这些值仅在副图图例中展示

#### Scenario: 页面不显示标注

- **WHEN** 用户在 K 线查看页悬停任意蜡烛
- **THEN** 不出现 B/S/D 标注与形态标注（▲/▼/◆）及其 tooltip，只显示 K 线数据 tooltip
