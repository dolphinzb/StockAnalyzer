## ADDED Requirements

### Requirement: 增量原始日线批量预取

系统 SHALL 在 `mode = incremental` 时，对 `MarketIncrementalSummary.realGapTaskKeys` 中的在市证券执行批量预取。每批 MUST 包含不超过 50 只证券，且每批 MUST 只发送一次 `hisHq` 请求。系统 MUST NOT 在 `mode = full` 时使用批量预取。

#### Scenario: 多个真实缺口证券触发批量请求
- **WHEN** 增量更新中有 120 只在市证券属于真实缺口
- **THEN** 系统按请求起点分成至少 3 批，每批发送一次 `hisHq` 请求，网络请求数远小于证券数

#### Scenario: 全量回填不使用批量
- **WHEN** 当前同步任务处于全量回填模式
- **THEN** 系统 MUST NOT 发送批量请求，每只证券仍按原有单股路径下载

### Requirement: 中断的增量续跑复用批量预取

当 `sync_mode = incremental` 且存在 pending 任务时，用户通过现有续跑入口恢复执行，系统 MUST 在启动调度器前按真实缺口执行批量预取，网络请求模式 MUST 与 `incremental()` 入口一致。该行为 MUST NOT 扩展到 `sync_mode = full` 的全量回填续跑。

#### Scenario: 增量 pending 任务续跑
- **WHEN** `sync_mode` 为 `incremental`，存在上次未完成的 pending 日线任务，用户触发续跑
- **THEN** 系统在启动调度前按 `realGapTaskKeys` 构建批量计划并预取，而不是直接逐只发送单股请求

#### Scenario: 全量回填续跑不批量
- **WHEN** `sync_mode` 为 `full`，用户继续全量回填
- **THEN** 系统 MUST NOT 触发批量预取，仍按原单股路径执行

### Requirement: 批量请求区间基于真实缺口

系统 MUST 只从 `realGapTaskKeys` 构建批次；`suspension_covered` 任务 MUST NOT 进入任何批次，且其 `last_success_date` MUST 保持不变。批次按 `previousTradingDay(firstMissingDate)` 分桶；每批请求起点 MUST 为桶内最早的 `previousTradingDay(firstMissingDate)`，终点 MUST 为 `latestTradeDate`。当 `suspensionDataState !== 'ok'` 时，系统 MUST NOT 因停牌原因排除任何任务。

#### Scenario: 不同缺失日的证券在同一批
- **WHEN** 股票 A 的 `firstMissingDate` 为 `2026-11-18`，股票 B 为 `2026-11-21`，最新交易日为 `2026-11-24`
- **THEN** 同批请求区间从 `2026-11-17` 到 `2026-11-24`；A 从 `11-18`、B 从 `11-21` 开始写入各自日线

#### Scenario: 停牌覆盖任务不进入批次
- **WHEN** 某任务被分类为 `suspension_covered`
- **THEN** 该任务不进入任何批次，`last_success_date` 保持不变，复牌后按既有分类规则重新纳入

#### Scenario: 停牌数据不可用时保守批量
- **WHEN** `suspensionDataState` 为 `stale` 或 `unavailable`
- **THEN** 系统不因停牌原因排除任何在市任务，所有真实缺口任务均可进入批次

### Requirement: 批量响应按证券拆分并保留因子判定数据

系统 MUST 按响应条目的 `code` 字段把 `hq` 拆分到对应证券，MUST NOT 将多个证券的 `hq` 合并为同一序列。每个任务从缓存序列中取自身 `[previousTradingDay(firstMissingDate), latestTradeDate]` 子集；写入时仍以 `firstMissingDate` 为起点，前一交易日 bar 只用于因子推导。顶层 `{}` 或请求 code 未在响应中出现 MUST 视为该证券本批无数据，MUST NOT 使整批失败；`status=2 non-existent` MUST 跳过，其它非 0 状态 MUST 判为批次失败并触发单股回退。

#### Scenario: 多证券响应按 code 拆分
- **WHEN** 一次批量响应包含 `cn_600519` 与 `cn_000001` 两个条目
- **THEN** 系统分别缓存两只证券的日线序列，MUST NOT 把两者的 `hq` 合并为同一序列

#### Scenario: 保留区间前一交易日的因子判定数据
- **WHEN** 某证券写入起点为 `2026-11-18`，而所在批的请求起点为 `2026-11-17`
- **THEN** 该证券仍能使用 `2026-11-17` 的 bar 判定首日除权除息，且该 bar 不作为新增日线写入

#### Scenario: 空响应与缺失代码不失败整批
- **WHEN** 批量响应顶层为 `{}`，或某个请求 code 未出现在响应中
- **THEN** 该证券视为本批无数据，整批不因此失败，断点推进沿用现有「无 bar 则推进到终点」语义

#### Scenario: 异常状态触发回退
- **WHEN** 批量响应中某条目 `status` 非 0 且不是 `non-existent`
- **THEN** 系统判该批失败，并使该批证券回退到原有单股请求路径

### Requirement: 退市隔离与单股回退

批次 MUST 只包含 `is_active = 1` 的证券；退市证券 MUST NOT 与在市证券混批。批次遇到 HTTP 500、解析异常或重试耗尽时，系统 MUST NOT 因批量失败直接把任务标记为 `failed`，而 MUST 让该批证券回退到原有单股请求路径，并沿用既有重试与失败判定。

#### Scenario: 退市证券不混批
- **WHEN** 待补任务中存在 `is_active = 0` 的证券
- **THEN** 该证券不进入在市批次，继续按原有单股路径处理或按既有规则跳过

#### Scenario: 批次 HTTP 500 后单股兜底
- **WHEN** 某批 `hisHq` 请求返回 HTTP 500
- **THEN** 系统对该批每只证券执行原有单股请求，任务失败语义与没有批量功能时一致

#### Scenario: 单股兜底仍失败
- **WHEN** 单股兜底请求也失败
- **THEN** 系统按现有 `handleFailure` 记录重试次数与下次重试时间，不引入新的任务失败状态

### Requirement: 批量能力开关与入口兼容

系统 SHALL 提供代码级开关 `SOHU_BATCH_ENABLED`；为 `false` 时 MUST NOT 发送批量请求，所有任务走单股路径。本变更 MUST NOT 新增 IPC 通道、UI 入口、数据库迁移或每日自动调度器；现有 `market:sync:incremental` 通道与「增量更新」按钮 MUST 保持不变。

#### Scenario: 关闭批量开关
- **WHEN** `SOHU_BATCH_ENABLED` 为 `false`
- **THEN** `incremental()` 不执行批量预取，网络请求模式与变更前一致

#### Scenario: 用户入口不变
- **WHEN** 用户升级到包含本变更的版本
- **THEN** 仍通过同一「增量更新」按钮触发，页面不出现新按钮，也不新增 IPC 通道

#### Scenario: 升级与回滚无需数据迁移
- **WHEN** 启用或回滚本变更
- **THEN** 不需要数据库迁移，`sync_state`、行情表与停牌事件表保持不变
