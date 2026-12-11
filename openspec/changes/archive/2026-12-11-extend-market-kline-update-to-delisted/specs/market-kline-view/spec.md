## MODIFIED Requirements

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

## ADDED Requirements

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
