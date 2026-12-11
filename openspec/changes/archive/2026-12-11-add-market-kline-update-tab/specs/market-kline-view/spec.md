## MODIFIED Requirements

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
- **THEN** 证券搜索被隐藏或禁用，更新覆盖全部在市证券

#### Scenario: 选择单只范围
- **WHEN** 用户在更新面板把范围切换为「单只证券」
- **THEN** 必须选中一只证券后才能开始更新

#### Scenario: 单只更新不展示步骤清单
- **WHEN** 单只更新正在执行或已完成
- **THEN** 更新面板只显示「更新中」与最终结果，不渲染步骤清单

#### Scenario: 更新成功后图表刷新
- **WHEN** 更新的是单只证券、与「K线查看」tab 当前选中的证券相同，且更新成功
- **THEN** 系统自动重新查询并渲染该证券的 K 线
