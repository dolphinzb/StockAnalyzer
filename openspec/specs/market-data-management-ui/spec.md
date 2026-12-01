# Spec: 行情库管理页面

**Capability**: market-data-management-ui  
**Status**: Active  
**Last Updated**: 2026-12-01

## Purpose

本规格定义行情库管理页面（`MarketDataView.vue`）的入口位置、同步状态展示口径、全量回填控制、增量更新控制与状态轮询行为。页面只负责触发与观测同步，不参与行情数据的写入与因子推导；任务计数按「每只证券一个日线任务」的单任务口径展示，不区分复权类型。

## Requirements
### Requirement: 系统提供独立的行情库管理页面

系统 SHALL 在侧边栏提供“行情库”入口，使用 `ViewId = 'market-data'` 和独立页面组件 `MarketDataView.vue`。页面 MUST NOT 复用设置页作为唯一入口。

#### Scenario: 用户进入行情库页面
- **WHEN** 用户点击侧边栏“行情库”
- **THEN** 系统切换到 `market-data` 页面并加载同步状态

#### Scenario: 首次打开页面
- **WHEN** 用户首次打开行情库页面且从未启动回填
- **THEN** 页面显示“未开始”状态，不自动生成任务、不发起下载

#### Scenario: 不自动执行增量
- **WHEN** 应用启动或到达收盘时间
- **THEN** 页面不自动触发增量更新，等待用户点击“增量更新”

### Requirement: 页面展示同步状态

系统 SHALL 通过 `market:sync:status` 展示 `MarketSyncStatus`，至少包含状态、运行模式、总数、待处理、运行中、成功、失败、最早缺失日期、最新交易日、待补任务数、当前任务、当前证券、最近错误、更新时间、停牌覆盖任务数、停牌覆盖最早断点、停复牌数据状态和最近成功采集时间。任务计数 MUST 按单任务口径统计：任务总数 = 市场级任务数 + 证券数，每只证券只对应一个日线任务；待补任务数与最早缺失日期 MUST 以证券为单位计算，并且 MUST 排除被已确认停牌区间覆盖的任务。页面 MUST 在“增量更新”标题后提供始终可见的“当日停复牌”文字链接；该链接 MUST NOT 因当日停牌或复牌数量为零而隐藏，当日停复牌数量与清单 MUST 通过弹窗展示，MUST NOT 作为常驻页面区块。

#### Scenario: 展示运行中状态
- **WHEN** 同步控制状态为 `running`
- **THEN** 页面显示运行中状态、进度统计、当前证券和当前任务

#### Scenario: 展示失败状态
- **WHEN** 存在 `failed` 任务
- **THEN** 页面显示失败数量、最近错误，并提供“重试失败”按钮

#### Scenario: 展示失败任务列表
- **WHEN** 页面加载到失败任务
- **THEN** 失败任务表展示股票代码、任务类型（日线任务显示为原始日线）、重试次数、最近错误和下次重试时间

#### Scenario: 任务总数按证券统计
- **WHEN** 全量回填任务已生成且证券池有 N 只在市与退市证券
- **THEN** 页面显示的任务总数为市场级任务数与 N 之和，不出现按复权类型放大的 3N 计数

#### Scenario: 待补任务数按证券统计
- **WHEN** 增量补跑前有 K 只证券落后于最新交易日，其中 J 只被已确认停牌区间覆盖
- **THEN** 页面显示的待补任务数为 `K - J`，不包含停牌覆盖任务

#### Scenario: 只有停牌覆盖任务
- **WHEN** 所有待补任务都被已确认停牌区间覆盖
- **THEN** 页面显示“已是最新”，同时显示停牌覆盖任务数与停牌覆盖最早断点，不把停牌首日显示为最早缺失日期，且“当日停复牌”链接仍然可见

#### Scenario: 停复牌数据不可用
- **WHEN** `suspensionDataState` 为 `stale` 或 `unavailable`
- **THEN** 页面在“当日停复牌”链接附近显示不可用或已过期提示，并展示按原有口径计算的缺失日期与任务数

#### Scenario: 当日没有停牌或复牌
- **WHEN** 当日停牌数和复牌数均为零
- **THEN** “当日停复牌”文字链接仍然显示，点击后弹窗展示明确空状态

### Requirement: 页面提供全量回填控制

系统 SHALL 提供“开始/继续”“重试失败”“刷新状态”操作，并将操作映射到对应 IPC。按钮 MUST 根据当前状态禁用，避免重复启动或无效控制。当 `sync_mode = incremental` 且存在 pending 任务时，系统 MUST 将全量回填按钮置灰；当 pending 归零后，即使 `sync_mode` 仍为 `incremental`，全量回填按钮 MUST 恢复可用。

#### Scenario: 开始首次回填
- **WHEN** 页面状态为 `idle` 且用户点击“开始全量回填”
- **THEN** 页面调用 `market:sync:start`，按钮进入运行中禁用状态

#### Scenario: 继续中断后的全量回填
- **WHEN** `sync_mode` 为 `full`，页面存在 `pending` 任务且状态为 `idle`，用户点击“继续全量回填”
- **THEN** 页面调用 `market:sync:start`，系统恢复全量任务调度

#### Scenario: 增量中断时禁用全量回填
- **WHEN** `sync_mode` 为 `incremental` 且存在 pending 任务
- **THEN** 全量回填按钮置灰，用户不能通过全量入口恢复中断的增量

#### Scenario: 增量完成后恢复全量回填
- **WHEN** `sync_mode` 仍为 `incremental`，但 pending 已归零
- **THEN** 全量回填按钮恢复可用，文案为“开始全量回填”

#### Scenario: 重试失败任务
- **WHEN** 存在失败任务且用户点击“重试失败”
- **THEN** 页面调用 `market:sync:retry-failed`，系统只重置失败任务并启动调度

#### Scenario: 部分股票失败时不影响已完成股票
- **WHEN** 股票 A 已全部成功、股票 B 部分任务失败，用户点击“重试失败”
- **THEN** 页面只重试股票 B 的失败任务，股票 A 的状态和数据保持不变

#### Scenario: 全部成功时禁用重试
- **WHEN** 不存在 `failed` 任务
- **THEN** “重试失败”按钮禁用

#### Scenario: 运行中禁用启动和重试
- **WHEN** 状态为 `running`
- **THEN** “开始/继续”和“重试失败”按钮禁用

### Requirement: 页面提供增量更新控制

系统 SHALL 在同一页面提供“增量更新”操作。点击该操作时，系统 SHALL 先显示确认弹框，提示用户先进行“刷新证券池”；仅在用户选择“我已刷新”后才调用 `market:sync:incremental`。该操作仅在全量回填完成、且不存在未完成的全量任务时可用；当 `sync_mode = incremental` 且存在 pending 任务时，该 pending MUST 视为可恢复的增量断点，而不是未完成的全量任务，增量按钮 MUST 保持可用并显示为“继续增量更新”。点击“继续增量更新” MUST 调用 `market:sync:incremental`，MUST NOT 调用 `market:sync:start`。页面 MUST 展示 `earliestMissingDate / latestTradeDate / incrementalTaskCount`，其中最早缺失日期与待补任务数 MUST 排除停牌覆盖任务。全量回填运行中 MUST 禁用增量更新；增量更新运行中 MUST 禁用全量回填。增量请求 SHALL 从各待补证券自身断点开始补跑，不得因为停止展示停牌股而删除其任务或永久跳过该股票。

#### Scenario: 全量完成后显示增量区间
- **WHEN** 全量回填完成且存在真实缺失交易日
- **THEN** 页面显示“最早缺失日期”“最新交易日”“待补任务数”，并启用“增量更新”按钮

#### Scenario: 点击增量更新
- **WHEN** 用户点击“增量更新”
- **THEN** 系统显示确认弹框，提示先进行“刷新证券池”，暂不调用 `market:sync:incremental`

#### Scenario: 确认已刷新后执行增量
- **WHEN** 用户在确认弹框中点击“我已刷新”
- **THEN** 系统关闭弹框并调用 `market:sync:incremental`，从各待补证券自身断点开始补跑

#### Scenario: 尚未刷新时取消增量
- **WHEN** 用户在确认弹框中点击“尚未刷新”，或通过关闭图标、遮罩层关闭弹框
- **THEN** 系统关闭弹框，不调用 `market:sync:incremental`，当前同步状态不变

#### Scenario: 已是最新
- **WHEN** 所有在市证券的必要任务都追平最新交易日，或剩余待补任务全部被已确认停牌区间覆盖，且不存在 pending 增量任务
- **THEN** 页面显示“已是最新”并禁用“增量更新”按钮

#### Scenario: 增量中断时继续增量
- **WHEN** `sync_mode` 为 `incremental` 且存在 pending 任务
- **THEN** 增量按钮文案为“继续增量更新”且保持可用；点击后调用 `market:sync:incremental` 恢复 pending 任务

#### Scenario: 未完成全量回填时禁用增量
- **WHEN** `sync_mode` 不是 `incremental`，且尚未完成全量回填或存在未完成的全量任务
- **THEN** “增量更新”按钮禁用，并提示先完成全量回填

#### Scenario: 全量与增量互斥
- **WHEN** 全量回填运行中或增量更新运行中
- **THEN** 页面禁用另一种模式的启动按钮

#### Scenario: 停牌股复牌后恢复增量
- **WHEN** 原本被停牌覆盖的股票复牌并产生真实缺失
- **THEN** 页面重新显示其断点对应的最早缺失日期和待补任务数，并启用“增量更新”

### Requirement: 页面提供当日停复牌弹窗

系统 SHALL 在行情库页面“增量更新”标题后提供“当日停复牌”文字链接。点击该链接 SHALL 打开弹窗，弹窗 MUST 展示最新交易日的当日停牌清单与当日复牌清单，至少包含股票代码、名称、停牌时间、预计复牌时间和停牌原因；复牌清单还 MUST 展示实际复牌日期或复牌确认时间。弹窗 MUST 展示停牌数、新增停牌数、复牌数、停牌覆盖任务数、数据状态与最近成功采集时间；清单为空时 MUST 显示明确的空状态。弹窗数据 SHALL 在打开时查询或刷新，MUST NOT 放入页面 1 秒状态轮询；刷新 MUST 受现有请求限速约束，MUST NOT 因此注册每日自动调度器。

#### Scenario: 打开当日停复牌弹窗
- **WHEN** 用户点击“增量更新”标题后的“当日停复牌”链接
- **THEN** 系统打开弹窗并展示最新交易日的停复牌统计、数据状态和清单

#### Scenario: 展示当日停牌清单
- **WHEN** 最新交易日存在已确认停牌的股票
- **THEN** 弹窗展示这些股票的代码、名称、停牌时间、预计复牌时间和原因

#### Scenario: 展示当日复牌清单
- **WHEN** 最新交易日存在已确认复牌的股票
- **THEN** 弹窗展示这些股票的代码、名称、停牌时间、实际复牌日期和原因

#### Scenario: 当日没有停复牌
- **WHEN** 最新交易日没有停牌或复牌记录
- **THEN** 弹窗显示“当日无停牌股票”和“当日无复牌股票”的空状态

#### Scenario: 展示数据新鲜度
- **WHEN** 弹窗加载停复牌状态
- **THEN** 弹窗显示最近成功采集时间；数据状态为 `stale` 或 `unavailable` 时显示警告

#### Scenario: 弹窗刷新
- **WHEN** 用户在弹窗中点击“刷新停复牌数据”
- **THEN** 系统在限速约束下刷新数据并更新弹窗内容，不启动行情同步任务

#### Scenario: 关闭弹窗
- **WHEN** 用户点击关闭按钮或遮罩层
- **THEN** 弹窗关闭，页面同步状态轮询继续，不改变既有缺失统计

### Requirement: 页面提供刷新证券池控制

系统 SHALL 在行情库页面提供“刷新证券池”按钮，并调用 `market:sync:refresh-universe`。该按钮仅在没有任何同步任务运行时可用；运行期间 MUST 同时禁用“开始/继续全量回填”“增量更新”与“刷新证券池”。页面 MUST 将 `mode = universe` 显示为“刷新证券池”，并复用现有状态轮询展示进度与错误。

#### Scenario: 点击刷新证券池
- **WHEN** 用户点击“刷新证券池”
- **THEN** 页面调用 `market:sync:refresh-universe`，并在成功后刷新同步状态

#### Scenario: 刷新期间禁用其它控制
- **WHEN** 同步状态为 `running` 且 `mode = universe`
- **THEN** 页面禁用“开始/继续全量回填”“增量更新”和“刷新证券池”按钮

#### Scenario: 展示刷新证券池模式
- **WHEN** 页面加载的同步状态中 `mode = universe`
- **THEN** 模式标签显示“刷新证券池”，而不是“全量回填”或“增量更新”

#### Scenario: 刷新命令失败
- **WHEN** 用户点击“刷新证券池”且 IPC 返回 `success = false`
- **THEN** 页面展示错误信息并保留当前状态，不静默吞掉失败

### Requirement: 页面轮询同步状态并及时停止

系统 SHALL 在页面挂载时立即查询一次 `market:sync:status`。轮询间隔 MUST 随状态自适应：`state = running` 时为 1 秒，其它状态为 5 秒；每次查询结束后 MUST 按最新状态重排下一次轮询。页面卸载时必须清除轮询定时器。

#### Scenario: 页面挂载
- **WHEN** 行情库页面挂载
- **THEN** 系统立即发起一次状态查询，并按当前状态启动自适应轮询（非运行态 5 秒）

#### Scenario: 同步进入运行态
- **WHEN** 状态查询返回 `state = running`
- **THEN** 下一次轮询在 1 秒后发起

#### Scenario: 同步结束进入非运行态
- **WHEN** 状态查询返回 `idle / completed / failed`
- **THEN** 下一次轮询在 5 秒后发起

#### Scenario: 页面卸载
- **WHEN** 用户离开行情库页面
- **THEN** 系统清除轮询定时器，不再发起状态查询

#### Scenario: 控制命令失败
- **WHEN** 任一控制 IPC 返回 `success = false`
- **THEN** 页面展示错误信息并保留当前状态，不静默吞掉失败
