## MODIFIED Requirements

### Requirement: 全量回填由用户显式启动并幂等生成任务

系统 SHALL 仅在用户调用 `market:sync:start` 时启动全量回填。系统 MUST NOT 在首次启动时自动创建全量任务或自动发起下载。启动时系统 SHALL 先确保证券池任务完成，且交易日历已由用户通过 `market:calendar:refresh` 手动更新（非空）；系统 MUST NOT 创建或执行 `calendar` 任务，MUST NOT 修改 `trading_calendar`。随后系统 SHALL 为每只证券幂等生成一个日线任务；重复调用 MUST NOT 生成重复任务。系统 MUST NOT 生成按复权类型拆分的 `qfq_daily / hfq_daily` 任务。若交易日历为空，系统 MUST 拒绝启动并返回提示用户先更新交易日历的错误。

#### Scenario: 首次点击开始
- **WHEN** `sync_state` 中无回填任务且交易日历非空，用户调用 `market:sync:start`
- **THEN** 系统只创建并执行 `active_codes / delisted_codes`，不执行 `calendar`，再为全部证券各生成一个日线任务

#### Scenario: 交易日历为空
- **WHEN** 交易日历为空且用户调用 `market:sync:start`
- **THEN** 系统拒绝启动并返回「请先更新交易日历」类提示，不创建日线任务

#### Scenario: 重复点击开始
- **WHEN** 已有任务，用户再次调用 `market:sync:start`
- **THEN** 系统不重复插入任务，按当前状态继续或恢复调度

#### Scenario: 首次启动不自动开始
- **WHEN** 应用首次启动且用户从未点击开始
- **THEN** `sync_state` 中不存在日线回填任务，系统不发起任何行情下载
