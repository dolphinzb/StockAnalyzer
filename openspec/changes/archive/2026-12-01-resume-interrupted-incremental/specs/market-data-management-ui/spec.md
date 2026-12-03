## MODIFIED Requirements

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
