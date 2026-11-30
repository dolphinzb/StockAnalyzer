## MODIFIED Requirements

### Requirement: 页面提供增量更新控制

系统 SHALL 在同一页面提供“增量更新”操作。点击该操作时，系统 SHALL 先显示确认弹框，提示用户先进行“刷新证券池”；仅在用户选择“我已刷新”后才调用 `market:sync:incremental`。该操作仅在全量回填完成且没有未完成的全量任务时可用。页面 MUST 展示 `earliestMissingDate / latestTradeDate / incrementalTaskCount`。全量回填运行中 MUST 禁用增量更新；增量更新运行中 MUST 禁用全量回填。

#### Scenario: 全量完成后显示增量区间
- **WHEN** 全量回填完成且存在缺失交易日
- **THEN** 页面显示“最早缺失日期”“最新交易日”“待补任务数”，并启用“增量更新”按钮

#### Scenario: 点击增量更新
- **WHEN** 用户点击“增量更新”
- **THEN** 系统显示确认弹框，提示先进行“刷新证券池”，暂不调用 `market:sync:incremental`

#### Scenario: 确认已刷新后执行增量
- **WHEN** 用户在确认弹框中点击“我已刷新”
- **THEN** 系统关闭弹框并调用 `market:sync:incremental`，从最早缺失日期对应的各证券断点开始补跑

#### Scenario: 尚未刷新时取消增量
- **WHEN** 用户在确认弹框中点击“尚未刷新”，或通过关闭图标、遮罩层关闭弹框
- **THEN** 系统关闭弹框，不调用 `market:sync:incremental`，当前同步状态不变

#### Scenario: 已是最新
- **WHEN** 所有在市证券的必要任务都追平最新交易日
- **THEN** 页面显示“已是最新”并禁用“增量更新”按钮

#### Scenario: 未完成全量回填时禁用增量
- **WHEN** 尚未完成全量回填或存在未完成的全量任务
- **THEN** “增量更新”按钮禁用，并提示先完成全量回填

#### Scenario: 全量与增量互斥
- **WHEN** 全量回填运行中或增量更新运行中
- **THEN** 页面禁用另一种模式的启动按钮
