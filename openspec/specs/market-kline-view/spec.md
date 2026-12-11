# Spec: K 线查看页面

**Capability**: market-kline-view  
**Status**: Active  
**Last Updated**: 2026-12-11

## Purpose

本规格定义侧边栏「K线查看」独立页面（`MarketKlineView.vue`，`ViewId = 'market-kline'`）的入口、证券搜索选股、周期与复权切换、图表渲染与既有缩放/平移/tooltip 交互、全历史一次加载与竞态处理，以及加载中/空数据/查询失败三态的差异化呈现。页面只做只读查询，不触发行情库同步。
## Requirements
### Requirement: 系统提供独立的 K 线查看页面入口

系统 SHALL 在侧边栏「股票列表」之后提供「K线查看」入口，使用 `ViewId = 'market-kline'` 与独立页面组件 `MarketKlineView.vue`。该页面 MUST NOT 依附于「行情库」页，MUST NOT 复用自选股 K 线弹窗作为容器。

页面 SHALL 分为「K线查看」与「行情更新」两个 tab：前者为现有只读图表视图，后者提供全市场或单只证券指定区间的直接更新。默认选中「K线查看」；切换 tab MUST NOT 丢失已选证券、周期与复权状态。

#### Scenario: 进入 K 线查看页
- **WHEN** 用户点击侧边栏「K线查看」
- **THEN** 系统切换到 `market-kline` 页面，默认显示「K线查看」tab 与证券搜索框、周期、复权切换控件

#### Scenario: 切换到行情更新 tab
- **WHEN** 用户点击「行情更新」tab
- **THEN** 系统显示更新面板（范围切换、证券搜索、起始日期、截止日期、开始更新按钮），不卸载图表 tab 的已选证券与周期复权状态

#### Scenario: 切回图表 tab
- **WHEN** 用户在「行情更新」tab 完成更新后切回「K线查看」
- **THEN** 图表 tab 保持原有选股与周期复权设置

### Requirement: 页面不触发同步

「K线查看」tab SHALL 只调用名录查询与 K 线只读查询，MUST NOT 调用 `market:sync:*` 接口。「行情更新」tab SHALL 只在用户点击「开始更新」后调用 `market:kline:update`，MUST NOT 调用 `market:sync:*`，MUST NOT 创建任务或改变行情库同步状态。

#### Scenario: 打开图表 tab
- **WHEN** 用户打开 K 线查看页或搜索证券
- **THEN** 系统只调用名录查询与 K 线只读查询，不调用 `market:sync:*` 接口

#### Scenario: 行情更新不使用任务机制
- **WHEN** 用户在「行情更新」tab 点击「开始更新」
- **THEN** 系统只调用 `market:kline:update` 并订阅其进度事件，不调用全量回填、增量补跑或重试失败任务

#### Scenario: 选择全市场范围
- **WHEN** 用户在更新面板把范围切换为「全市场」
- **THEN** 证券搜索被隐藏或禁用，页面显示「在市 / 退市」选项并默认选中「在市」，更新覆盖所选范围的证券

#### Scenario: 选择单只范围
- **WHEN** 用户在更新面板把范围切换为「单只证券」
- **THEN** 证券搜索恢复可用，候选包含在市与退市证券，必须选中一只证券后才能开始更新

#### Scenario: 单只更新不展示步骤清单
- **WHEN** 单只更新正在执行或已完成
- **THEN** 更新面板只显示「更新中」与最终结果，不渲染步骤清单

#### Scenario: 更新成功后图表刷新
- **WHEN** 更新的是单只证券、与「K线查看」tab 当前选中的证券相同，且更新成功
- **THEN** 系统自动重新查询并渲染该证券的 K 线

### Requirement: 行情更新面板支持在市/退市范围与退市证券选择

「行情更新」面板 SHALL 在 `scope = 'market'` 时提供「在市 / 退市」单选，默认「在市」；选择结果 MUST 通过 `MarketKlineUpdateRequest.universe` 传给主进程。`scope = 'stock'` 时该选项 MUST 隐藏或不生效。

单只证券搜索 SHALL 使用包含退市证券的名录查询；图表 tab 当前选中的证券（无论在市或退市）变化并切换到「行情更新」tab 时，面板 MUST 同步该证券的代码、名称与关键字。面板 MUST NOT 覆盖用户正在输入但尚未选择的搜索文本。

全市场进度与结果文案 SHALL 按所选范围显示「在市证券」或「退市证券」，总数 MUST 与本次目标列表一致。

#### Scenario: 全市场默认在市
- **WHEN** 用户切换到「全市场」范围且未改动在市/退市选项
- **THEN** 面板默认选中「在市」，开始更新时请求携带 `universe = 'active'`

#### Scenario: 切换到退市范围
- **WHEN** 用户把全市场范围切换为「退市」并点击开始更新
- **THEN** 请求携带 `scope = 'market'`、`universe = 'delisted'`，进度与结果只统计退市证券

#### Scenario: 单只搜索包含退市证券
- **WHEN** 用户在单只范围输入某只退市证券的代码或名称
- **THEN** 下拉候选包含该退市证券，选中后可发起更新

#### Scenario: 图表选中证券带入更新面板
- **WHEN** 用户在图表 tab 选中一只证券（含退市）后切换到「行情更新」tab
- **THEN** 面板的证券代码、名称与搜索关键字同步为该证券，不必重新搜索

#### Scenario: 切回在市范围
- **WHEN** 用户从「退市」切回「在市」并开始更新
- **THEN** 请求携带 `universe = 'active'`，不再包含退市证券

#### Scenario: 退市范围无数据
- **WHEN** 退市范围内多只证券数据源无数据
- **THEN** 面板按写入 0 条展示结果，不把无数据误报为更新失败

### Requirement: 页面支持证券搜索选股

页面 SHALL 提供证券代码/名称搜索框，调用 `marketDataAPI.listSecurities` 获取候选并在下拉列表中选择；输入 MUST 防抖 300ms 后才发起请求，并发响应 MUST 只采纳最后一次请求的结果。选中后 SHALL 展示该证券的代码与名称。

#### Scenario: 输入关键字搜索
- **WHEN** 用户输入「浦发」并停止输入 300ms
- **THEN** 系统发起一次名录查询并在下拉列表展示匹配证券

#### Scenario: 快速连续输入
- **WHEN** 用户连续输入多个字符，先发请求晚于后发请求返回
- **THEN** 页面只保留最后一次请求的结果，过期响应不覆盖当前候选

#### Scenario: 选中证券
- **WHEN** 用户从下拉列表选择某只证券
- **THEN** 页面顶部显示其代码与名称，并立即加载该证券的 K 线

### Requirement: 页面支持周期与复权切换

页面 SHALL 提供日线/周线/月线切换与不复权/前复权/后复权切换，默认周期为日线、默认复权为前复权。每次切换 MUST 按当前股票、周期与复权重新查询，并把结果交给图表渲染。

#### Scenario: 切换到周线
- **WHEN** 用户点击「周线」
- **THEN** 系统以 `period = 'w'` 与当前复权类型重新查询并渲染周线

#### Scenario: 切换到后复权
- **WHEN** 用户点击「后复权」
- **THEN** 系统以 `adjust = 'hfq'` 与当前周期重新查询并渲染后复权 K 线

#### Scenario: 未选股时切换
- **WHEN** 用户尚未选中证券就点击周期或复权按钮
- **THEN** 系统只更新控件选中态，不发起 K 线查询，不显示错误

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

### Requirement: 全历史一次加载并处理竞态

页面 SHALL 在选股、切周期或切复权后一次性请求并展示对应全部历史 K 线，不在渲染进程做分页或增量拼接。并发请求 MUST 通过递增请求序号丢弃过期响应。

#### Scenario: 加载全历史
- **WHEN** 用户选中某只证券且查询成功
- **THEN** 系统一次性把该证券全部历史 K 线交给图表，默认显示最新数据在右侧

#### Scenario: 快速切换周期
- **WHEN** 用户连续点击「周线」「月线」，周线响应晚于月线返回
- **THEN** 页面只渲染月线结果，周线的过期响应被丢弃

#### Scenario: 切换期间保留图面
- **WHEN** 用户切换周期或复权且新查询仍在进行
- **THEN** 系统显示加载中状态，成功返回后才替换当前图面

### Requirement: 页面区分加载中、空数据与查询失败

页面 SHALL 对加载中、空数据与查询失败给出不同呈现，MUST NOT 用同一空图表混淆。有数据时 SHALL 在图表底部显示「滚轮缩放 | 拖动平移」操作提示，无数据时不显示。

#### Scenario: 查询中
- **WHEN** K 线查询已发出且尚未返回
- **THEN** 页面显示加载中状态，不显示误导性的空数据文案

#### Scenario: 空数据
- **WHEN** 查询成功但返回空数组
- **THEN** 页面显示「暂无该周期/复权 K 线数据」，并隐藏操作提示

#### Scenario: 查询失败
- **WHEN** `market:kline:query` 以 rejected promise 返回
- **THEN** 页面显示错误信息与重试操作，不显示空数据文案冒充正常结果

#### Scenario: 有数据时显示操作提示
- **WHEN** 图表成功渲染 K 线
- **THEN** 页面在图表底部显示「滚轮缩放 | 拖动平移」提示

