# Spec: 全市场行情同步

**Capability**: market-data-sync  
**Status**: Active  
**Last Updated**: 2026-12-04

## Purpose

本规格定义全市场行情库的全量回填、手动增量补跑、任务持久化、失败重试、限速、数据质量记录与同步状态查询。
## Requirements
### Requirement: 系统支持全市场全历史回填

系统 SHALL 支持从 `19900101` 开始对全市场证券发起日线全量回填。系统 MUST 由数据源仅返回上市后的交易日数据，MUST NOT 按 `list_date` 分段发起请求。一次日线任务 MUST 同时产出原始日线、前复权因子与后复权因子，MUST NOT 为同一证券对同一区间重复请求数据源。当日线响应因数据缺口被截断或返回空时，系统 SHALL 按「缺口导航续拉」对尚未覆盖的区间追加请求，追加请求的区间 MUST NOT 与已成功写入的区间重叠。

#### Scenario: 新库首次回填
- **WHEN** 用户首次调用 `market:sync:start` 开始回填
- **THEN** 系统为每只证券生成一个日线任务，起始日期为 `19900101`，该任务产出的 raw/qfq/hfq 结果来自同一批原始日线

#### Scenario: 未上市期间返回空
- **WHEN** 某证券在请求区间早期尚未上市，数据源返回空数据
- **THEN** 系统视为正常结果，不将该任务标记为失败

#### Scenario: 同一证券同一区间只请求一次
- **WHEN** 某证券的日线任务执行全历史回填，且响应一次覆盖到最新交易日
- **THEN** 系统只对该区间发起一次搜狐 `hisHq` 请求，前复权与后复权因子由该请求结果在本地推导，不为复权类型单独发起请求

#### Scenario: 响应被缺口截断时追加请求
- **WHEN** 搜狐响应因长数据缺口截断，末行早于请求终点且未追平最新交易日
- **THEN** 系统从缺口之后第一个有数据的交易日继续请求，追加区间不与已写入区间重叠，最终由多次响应的并集推导因子

### Requirement: 全量回填由用户显式启动并幂等生成任务

系统 SHALL 仅在用户调用 `market:sync:start` 时启动全量回填。系统 MUST NOT 在首次启动时自动创建全量任务或自动发起下载。启动时系统 SHALL 先确保证券池与交易日历任务完成，再为每只证券幂等生成一个日线任务；重复调用 MUST NOT 生成重复任务。系统 MUST NOT 生成按复权类型拆分的 `qfq_daily / hfq_daily` 任务。

#### Scenario: 首次点击开始
- **WHEN** `sync_state` 中无回填任务，用户调用 `market:sync:start`
- **THEN** 系统先创建并执行 `active_codes / delisted_codes / calendar`，再为全部证券各生成一个日线任务

#### Scenario: 重复点击开始
- **WHEN** 已有任务，用户再次调用 `market:sync:start`
- **THEN** 系统不重复插入任务，按当前状态继续或恢复调度

#### Scenario: 首次启动不自动开始
- **WHEN** 应用首次启动且用户从未点击开始
- **THEN** `sync_state` 中不存在日线回填任务，系统不发起任何行情下载

### Requirement: 系统支持手动刷新证券池

系统 SHALL 提供 `market:sync:refresh-universe` 控制入口，用于重新执行 `active_codes` 与 `delisted_codes` 市场级任务并更新本地 `securities`。系统 MUST NOT 在该操作中执行 `calendar` 任务，MUST NOT 重置已成功的日线任务或删除已写入的行情数据。市场级任务全部成功后，系统 SHALL 为本地名录中缺少 `raw_daily` 任务的证券幂等补建日线任务，并调度执行这些任务，使新上市证券获得完整历史。

#### Scenario: 刷新全量回填后新上市的证券
- **WHEN** 全量回填已完成，交易所名录新增 `430047` 且本地 `securities` 尚无该记录，用户调用 `market:sync:refresh-universe`
- **THEN** 系统重新执行 `active_codes` 与 `delisted_codes` 并写入 `430047`，为其生成 `raw_daily` 任务并下载全历史，已有证券的任务状态与数据保持不变

#### Scenario: 重复刷新不产生重复任务
- **WHEN** 用户连续两次调用 `market:sync:refresh-universe`，且两次名录没有新增证券
- **THEN** 系统不生成重复的日线任务，已存在的 `raw_daily` 任务保持原有状态

#### Scenario: 刷新不重跑交易日历
- **WHEN** 用户调用 `market:sync:refresh-universe`
- **THEN** 系统不执行 `calendar` 任务，`trading_calendar` 表保持不变

#### Scenario: 市场级任务失败时中止
- **WHEN** `active_codes` 或 `delisted_codes` 任务失败
- **THEN** 系统不补建新证券日线任务，控制状态置为 `failed`，并展示最近错误

#### Scenario: 刷新完成后增量恢复可用
- **WHEN** 刷新证券池完成，新增证券的日线任务已成功且其它证券已追平最新交易日
- **THEN** 用户调用 `market:sync:incremental` 可正常执行，不再因证券数多于任务数而拒绝

### Requirement: 失败任务重试不影响已完成股票

系统 SHALL 提供 `market:sync:retry-failed`。该操作 MUST 只把 `failed` 任务改为 `pending`，重置 `retry_count` 与 `next_retry_at`，并启动调度。系统 MUST NOT 重置 `success` 任务，MUST NOT 重新生成全量任务，MUST NOT 删除已完成股票的数据。部分股票失败时，系统 SHALL 只重试失败任务，已完成股票保持不变；失败粒度 MUST 为单只证券（原始日线、因子、派生任一环节异常都视为该证券任务失败）。控制状态 MUST 持久化到 `meta.sync_control_state`，取值为 `idle / running / completed / failed`。

#### Scenario: 单股票任务失败
- **WHEN** 某证券的日线任务失败（原始日线或因子写入异常），用户点击“重试失败”
- **THEN** 系统只把该证券的任务改为 `pending` 并重试，其它证券的任务状态与已写入数据保持不变

#### Scenario: 部分股票失败
- **WHEN** 股票 A 任务成功、股票 B 任务失败，用户点击“重试失败”
- **THEN** 系统只重试股票 B，股票 A 的任务状态和数据保持不变

#### Scenario: 全部成功时无失败可重试
- **WHEN** `sync_state` 中不存在 `failed` 任务
- **THEN** “重试失败”为空操作，不生成新任务

#### Scenario: 重启后不自动继续
- **WHEN** 应用重启且存在未完成任务
- **THEN** 系统把 `running` 任务回退为 `pending`，控制状态改为 `idle`，等待用户点击继续

### Requirement: 系统支持手动触发的增量补跑

系统 SHALL 仅在用户调用 `market:sync:incremental` 时执行增量补跑。系统 MUST NOT 注册新库每日自动调度器，MUST NOT 自动执行增量。增量仅在全量回填完成后可用。对 `is_active = 1` 的每只证券的日线任务，起点 MUST 为 `last_success_date` 的下一个交易日，终点为最新交易日；如果任一必要任务的 `last_success_date` 为空，系统 MUST 拒绝启动并提示先执行全量回填。增量请求 SHALL 以 `last_success_date` 作为请求下界（锚点，包含在同一请求内），用于识别区间首日是否发生除权除息；请求下界 MUST NOT 由 `firstMissingDate` 前移推导，避免锚点落到停牌日。区间内发生除权除息时，系统 MUST 使用库内原始日线重算前复权因子，MUST NOT 为此补拉全历史数据。系统 MUST 按每只待补证券计算 `firstMissingDate`，并按已确认停牌区间把任务分类为真实缺口或 `suspension_covered`；对每个真实缺口任务，系统 MUST 计算 `effectiveFirstMissingDate`，即从 `firstMissingDate` 起沿交易日历跳过已确认停牌覆盖的交易日后的第一个交易日。全局最早缺失日期 MUST 取所有真实缺口任务 `effectiveFirstMissingDate` 的最小值，待补任务数 MUST 只统计真实缺口任务。被停牌覆盖的任务数、停牌覆盖最早断点与当日停复牌统计 SHALL 一并写入状态。

#### Scenario: 多日未更新后补跑

- **WHEN** 某证券最后成功日为 `2026-11-17`，最新交易日为 `2026-11-24`，用户点击“增量更新”
- **THEN** 系统从 `2026-11-18` 开始补到 `2026-11-24`（请求区间额外包含 `2026-11-17` 作为锚点用于因子合并）

#### Scenario: 不同股票从各自缺失日补

- **WHEN** 股票 A 最后成功日为 `2026-11-17`，股票 B 为 `2026-11-20`，最新交易日为 `2026-11-24`
- **THEN** 页面显示最早缺失日 `2026-11-18`，A 从 `2026-11-18` 补、B 从 `2026-11-21` 补

#### Scenario: 停牌导致的缺失不计入最早缺失日

- **WHEN** 股票 C 最后成功日为 `2026-11-09`，停牌起始日为 `2026-11-10`，此后持续停牌至最新交易日 `2026-11-24`
- **THEN** 系统把 C 标记为 `suspension_covered`，不把其 `2026-11-10` 计入 `earliestMissingDate` 和 `incrementalTaskCount`

#### Scenario: 复牌日等于最新交易日

- **WHEN** 股票 E 最后成功日为 `2026-12-01`，停牌区间为 `[2026-12-02, 2026-12-03)`，最新交易日为 `2026-12-03`
- **THEN** 系统把 E 计入真实缺口，`incrementalTaskCount` 加 1，但 `earliestMissingDate` 取 `2026-12-03`，不显示停牌日 `2026-12-02`

#### Scenario: 长期停牌后复牌

- **WHEN** 股票 F 最后成功日为 `2026-10-12`，停牌区间为 `[2026-10-13, 2026-12-04)`，最新交易日为 `2026-12-04`
- **THEN** 系统把 F 计入真实缺口，`earliestMissingDate` 取 `2026-12-04`，不显示停牌首日 `2026-10-13`

#### Scenario: 缺失早于停牌首日仍为真实缺口

- **WHEN** 股票 D 最后成功日为 `2026-11-05`，停牌起始日为 `2026-11-10`，最新交易日为 `2026-11-24`
- **THEN** D 的 `firstMissingDate` 为 `2026-11-06`，早于停牌首日，仍计入真实缺口，且 `effectiveFirstMissingDate` 与 `firstMissingDate` 相同

#### Scenario: 停牌期间夹带未覆盖交易日

- **WHEN** 某任务从 `firstMissingDate` 到最新交易日之间存在既不在停牌区间内、又没有原始日线的交易日
- **THEN** 系统不把该任务标记为 `suspension_covered`，仍计入真实缺口，并把 `effectiveFirstMissingDate` 取为该任务第一个未被停牌覆盖的交易日

#### Scenario: 锚点固定为最后成功日

- **WHEN** 某任务从停牌日开始的缺失被判定为真实缺口，执行增量补跑
- **THEN** 系统以该任务 `last_success_date` 作为请求下界，即使该日期不是 `firstMissingDate` 的前一交易日

#### Scenario: 复牌后重新纳入待补

- **WHEN** 某 `suspension_covered` 任务对应股票出现实际复牌日，缺失区间不再全部被停牌覆盖
- **THEN** 该任务恢复为真实缺口，按 `effectiveFirstMissingDate` 重新计入 `earliestMissingDate`，并计入 `incrementalTaskCount`

#### Scenario: 停复牌数据不可用时保守统计

- **WHEN** 停复牌数据未覆盖最新交易日或采集失败
- **THEN** 系统不把任何任务标记为 `suspension_covered`，`effectiveFirstMissingDate` 等于 `firstMissingDate`，按原有口径统计所有在市证券的缺失

#### Scenario: 没有缺失数据

- **WHEN** 所有在市证券的必要任务 `last_success_date` 都等于最新交易日
- **THEN** 系统不生成任务，页面显示“已是最新”

#### Scenario: 只有停牌覆盖任务

- **WHEN** 所有待补任务均被已确认停牌区间覆盖
- **THEN** `earliestMissingDate` 为 `null`，`incrementalTaskCount` 为 `0`，`suspensionCoveredTaskCount` 大于 `0`

#### Scenario: 未完成全量回填时拒绝增量

- **WHEN** 存在必要任务没有 `last_success_date`
- **THEN** 系统拒绝启动增量，提示用户先完成全量回填

#### Scenario: 退市证券跳过增量

- **WHEN** 增量任务扫描到 `is_active = 0` 的证券
- **THEN** 系统不为其生成日线任务

#### Scenario: 不自动执行增量

- **WHEN** 应用启动或日期到达收盘后
- **THEN** 系统不自动创建或执行增量任务，等待用户点击“增量更新”

#### Scenario: 增量除权重标定不额外拉全历史

- **WHEN** 增量区间内检测到除权除息事件
- **THEN** 系统基于库内已有原始日线重算全历史前复权因子，不再向数据源发起全历史请求

### Requirement: 全量回填与增量更新互斥

系统 SHALL 在同一时间只允许一种同步模式运行。全量回填运行中或存在未完成的全量任务时，系统 MUST 拒绝增量更新；增量更新运行中时，系统 MUST 拒绝全量回填；刷新证券池运行中时，系统 MUST 拒绝全量回填与增量更新；全量回填或增量更新运行中时，系统 MUST 拒绝刷新证券池。系统 SHALL 通过 `meta.sync_mode` 区分 `full / incremental / universe` 三种模式。

#### Scenario: 全量运行中拒绝增量
- **WHEN** `sync_control_state = running` 且 `sync_mode = full`，用户点击“增量更新”
- **THEN** 系统拒绝请求并提示全量回填尚未完成

#### Scenario: 增量运行中拒绝全量
- **WHEN** `sync_control_state = running` 且 `sync_mode = incremental`，用户点击“全量回填”
- **THEN** 系统拒绝请求并提示增量更新正在进行

#### Scenario: 刷新运行中拒绝全量与增量
- **WHEN** `sync_control_state = running` 且 `sync_mode = universe`，用户点击“全量回填”或“增量更新”
- **THEN** 系统拒绝请求并提示刷新证券池尚未完成

#### Scenario: 全量或增量运行中拒绝刷新
- **WHEN** `sync_control_state = running` 且 `sync_mode = full` 或 `incremental`，用户点击“刷新证券池”
- **THEN** 系统拒绝请求并提示当前同步尚未完成

### Requirement: 同步任务持久化并支持断点续跑

系统 SHALL 在 `sync_state` 表中持久化同步任务状态，任务主键为 `task_key`。系统 MUST 在进程重启后保留 `pending / failed` 任务状态，但 MUST NOT 自动继续执行；`running` 任务 MUST 回退为 `pending`，控制状态置为 `idle`，等待用户继续。

#### Scenario: 任务写入状态表
- **WHEN** 系统为一证券生成 `raw_daily` 任务
- **THEN** `sync_state` 中存在对应 `task_key`，初始状态为 `pending`

#### Scenario: 重启后保留断点
- **WHEN** 同步过程中应用退出，重启后存在 `pending` 任务
- **THEN** 系统保留任务并显示可继续状态，但不自动发起下载

#### Scenario: 用户继续后断点续跑
- **WHEN** 控制状态为 `idle` 且用户调用 `market:sync:start`
- **THEN** 系统从 `sync_state` 的 `pending` 任务继续执行

#### Scenario: 运行中失败任务到期重试
- **WHEN** 控制状态为 `running` 且某任务状态为 `failed`、`next_retry_at` 不晚于当前时间
- **THEN** 系统重新调度该任务

### Requirement: 行情库 K 线下载使用搜狐数据源

行情库的全量回填与增量下载 SHALL 使用搜狐 `hisHq` 作为唯一 K 线数据源。系统 MUST NOT 在这些路径中调用 `stock-sdk.getHistoryKline()`，MUST NOT 在搜狐请求失败时改用东方财富数据补齐任务。系统 MAY 调用东方财富 K 线接口作为**日期探针**，仅用于读取「某日之后第一个有数据的交易日」以定位搜狐续拉起点；探针结果 MUST NOT 写入 `kline_daily_raw` 或 `adjust_factors`，MUST NOT 参与因子推导，探针失败 MUST NOT 被记为行情任务失败。证券池、交易日历、名称补全和搜索 SHALL 继续使用 `stock-sdk`。

搜狐 K 线请求 SHALL 使用 `period=d`、`order=A`、`stat=0`、`rt=json`，证券代码 MUST 添加 `cn_` 前缀，响应 MUST 按 GBK 解码。同步服务 MUST 只向适配器请求原始日线（`adjust` 为空），前复权与后复权 MUST 由同步服务基于原始日线与涨跌额/涨跌幅在本地推导；适配器 MUST NOT 承担复权序列生成职责。

#### Scenario: 全量回填使用搜狐
- **WHEN** 用户启动行情库全量回填并下载某证券 K 线
- **THEN** 系统请求搜狐 `hisHq`，不调用 `stock-sdk.getHistoryKline()` 获取 K 线

#### Scenario: 增量下载使用搜狐
- **WHEN** 用户对已有行情库执行增量补跑
- **THEN** 系统使用搜狐 `hisHq` 拉取增量区间日线，并按现有 `last_success_date` 语义推进

#### Scenario: 复权因子在同步服务内派生
- **WHEN** 同步服务执行某证券的日线任务
- **THEN** 复用同一次原始日线响应推导 qfq/hfq 因子，不向搜狐请求复权数据，也不为复权类型发起第二次请求

#### Scenario: 搜狐失败不回退
- **WHEN** 搜狐 K 线请求失败且达到最大重试次数
- **THEN** 任务置为 `failed` 并记录错误，系统不改用东方财富数据补齐该任务

#### Scenario: 日期探针不参与行情数据
- **WHEN** 系统调用东方财富接口定位续拉起点并得到日期 `d`
- **THEN** 系统仅用 `d` 构造搜狐请求，东方财富返回的 OHLCV MUST NOT 被写入或用于因子推导

#### Scenario: 元数据仍使用 stock-sdk
- **WHEN** 同步服务执行证券池、交易日历、名称补全或搜索
- **THEN** 系统继续使用 `stock-sdk` 的对应能力

### Requirement: 同步限速与失败退避可配置

系统 SHALL 同时限制并发数和请求时间间隔。并发默认 10、最大 15；HTTP 请求 MUST 按最小间隔匀速放行，默认 3 req/s（333ms 间隔），并可通过 `meta.sync_rps` 换算间隔，最大 20 req/s。所有 K 线 HTTP 请求（含重试）MUST 计入限速；并发数 MUST NOT 作为唯一限速手段。证券池、交易日历、名称补全和搜索继续由 `stock-sdk` 提供，其 SDK 内部限流 MUST 由 `meta.sync_rps` 解析后传入，且 MUST NOT 成为比服务层更低的瓶颈；搜狐 K 线适配器 MUST NOT 宣称具备 `stock-sdk` 内部限流。

任务失败时系统 SHALL 最多自动重试 3 次。退避 MUST 使用基础延迟 1000ms、指数因子 2、最大延迟 60000ms，并附加 0～500ms 随机抖动；若响应包含 `Retry-After`，取计算延迟与 `Retry-After` 的较大值。超过最大重试次数后任务 MUST 置为 `failed`，不再自动重试。

#### Scenario: 默认并发
- **WHEN** 用户未配置并发数并启动全量回填
- **THEN** 系统最多同时执行 10 个下载任务

#### Scenario: 并发上限
- **WHEN** 用户将并发数配置为 30
- **THEN** 系统实际并发数仍不超过 15

#### Scenario: 匀速放行不产生突发
- **WHEN** 30 个任务同时请求且单任务 10ms 完成
- **THEN** 相邻两次 HTTP 请求放行时间至少间隔 333ms

#### Scenario: RPS 上限
- **WHEN** 用户将请求速率配置为 30 req/s
- **THEN** 任意 1 秒窗口内实际 HTTP 请求数不超过 20

#### Scenario: 日志包含可诊断的失败原因
- **WHEN** 任务因网络错误失败，顶层异常仅为 `fetch failed`
- **THEN** 日志与 `sync_state.last_error` MUST 包含请求上下文（URL 或股票代码/复权类型/日期区间）以及底层 cause 的错误码

#### Scenario: 失败退避递增
- **WHEN** 某任务因网络错误失败且 `retry_count` 从 1 增加到 3
- **THEN** 系统按约 1s、2s、4s 递增写入 `next_retry_at`，并叠加随机抖动

#### Scenario: 达到最大重试次数
- **WHEN** 某任务连续失败且已完成 3 次自动重试
- **THEN** 系统把任务置为 `failed`，不再自动重试，等待用户点击“重试失败”

#### Scenario: 数据源返回 Retry-After
- **WHEN** 数据源返回 429 且包含 `Retry-After`
- **THEN** 系统取计算延迟与 `Retry-After` 的较大值作为 `next_retry_at`

### Requirement: 因子由原始日线单次推导，周/月缓存仅依赖原始日线

系统 SHALL 在同一日线任务内由原始日线推导 `adjust_factors`，推导结果 MUST 同时包含 `qfq_factor` 与 `hfq_factor`。不复权 `kline_weekly_raw / kline_monthly_raw` SHALL 仅依赖 `kline_daily_raw` 写入成功即可派生，不等待因子推导完成。复权周/月线在读取时要求对应因子存在；因子缺失时系统 MUST NOT 返回复权周/月线。

#### Scenario: 单任务成功即生成因子
- **WHEN** 某证券日线任务完成原始日线写入与因子推导
- **THEN** 系统写入该证券因子，并保留由原始日线派生的不复权周线与月线

#### Scenario: 因子缺失时复权周/月不可用
- **WHEN** 某证券存在原始日线但 `adjust_factors` 为空
- **THEN** 系统仍返回不复权周/月线，复权周/月线读取返回不可用

#### Scenario: 原始收盘价无效时跳过该日因子
- **WHEN** 某交易日原始收盘价为 null 或非正
- **THEN** 系统不写入该日因子，记录 `factor_invalid` 质量异常，原始日线导入继续进行

### Requirement: 升级后按单任务口径继续已有回填

系统 SHALL 在同步服务启动时把 `sync_state` 收敛到单任务口径：删除存量 `qfq_daily / hfq_daily` 任务行，保留 `raw_daily` 任务的 `last_success_date` 作为断点。系统 MUST NOT 重置已成功且因子完整的证券；仅当某证券 `raw_daily` 已成功但 `adjust_factors` 缺失或不完整时，系统 SHALL 将其日线任务重置为 `pending` 并记录日志，由下一次全量回填补算因子。

#### Scenario: 旧库升级后不重复下载
- **WHEN** 旧库中某证券 `raw_daily` 成功且 `adjust_factors` 覆盖其全部原始日线
- **THEN** 升级后该证券任务保持 `success`，系统不重新请求该证券数据

#### Scenario: 旧库升级后补算缺失因子
- **WHEN** 旧库中某证券 `raw_daily` 成功但 `adjust_factors` 缺失或行数少于原始日线
- **THEN** 升级后该证券日线任务重置为 `pending`，下一次全量回填只需一次请求即可补齐因子

#### Scenario: 旧任务行被清理
- **WHEN** 升级后的同步服务启动
- **THEN** `sync_state` 中不再存在 `qfq_daily / hfq_daily` 任务行，任务总数按每只证券一个日线任务统计

### Requirement: 质量异常记录但不阻断导入

系统 SHALL 将检测到的缺口、OHLC 非法、重复、异常价格波动、长期未更新和因子非法写入 `data_quality_issues`。这些异常 MUST NOT 阻断原始数据导入。缺口记录 SHALL 区分原因：本地交易日历有该交易日但搜狐未返回，`detail` 标明为数据源缺失；搜狐与日期探针均无该交易日，`detail` 标明为两源均无。缺口写入 MUST 对同一 `(stock_code, trade_date, issue_type)` 幂等（同键覆盖），MUST NOT 因任务重跑产生重复行；单次任务记录的缺口条数 MUST 受上限约束。

#### Scenario: 记录交易日缺口
- **WHEN** 交易日历存在某交易日但证券当日无日线数据
- **THEN** 系统写入 `gap` 类型质量问题，数据导入继续进行

#### Scenario: 区分缺口原因
- **WHEN** `510090` 在 `2018-09-10` 无日线，而日期探针显示该日有数据
- **THEN** 系统写入 `gap` 且 `detail` 标明「数据源缺失」，不把该日标记为两源均无

#### Scenario: 重复任务不产生重复缺口
- **WHEN** 同一证券的任务因断点停滞被多次重跑
- **THEN** `data_quality_issues` 中同一 `(stock_code, trade_date, 'gap')` 只保留一行

#### Scenario: 记录 OHLC 非法
- **WHEN** 某日 `low` 大于 `open` 或 `close`，或 `high` 小于 `open` 或 `close`
- **THEN** 系统写入 `ohlc_invalid` 类型质量问题，数据导入继续进行

#### Scenario: 记录因子非法
- **WHEN** 某日 raw 收盘价小于等于 0，或推导出的 qfq/hfq 因子非正
- **THEN** 系统写入 `factor_invalid` 类型质量问题，原始日线导入继续进行

### Requirement: 同步状态可查询

系统 SHALL 通过 `market:sync:status` 向渲染进程返回 `MarketSyncStatus`，包含 `state / mode / total / pending / running / success / failed / earliestMissingDate / latestTradeDate / incrementalTaskCount / currentTaskKey / currentStockCode / currentStockName / lastError / updatedAt / suspendedCount / newlySuspendedCount / resumedCount / suspensionCoveredTaskCount / suspensionCoveredEarliestDate / suspensionDataState / suspensionDataUpdatedAt`。其中 `earliestMissingDate` MUST 取所有真实缺口任务 `effectiveFirstMissingDate` 的最小值，MUST NOT 取 `firstMissingDate` 的最小值，也 MUST NOT 包含停牌覆盖任务；`incrementalTaskCount` MUST 只统计真实缺口任务；`suspensionCoveredTaskCount` 与 `suspensionCoveredEarliestDate` MUST 描述被停牌覆盖而排除的任务；`suspensionDataState` MUST 取 `ok / stale / unavailable` 之一；`suspensionDataUpdatedAt` MUST 为最近一次成功采集时间或 `null`。

#### Scenario: 查询同步状态

- **WHEN** 渲染进程请求 `market:sync:status`
- **THEN** 系统返回基于 `sync_state`、`meta.sync_control_state` 与停牌事件聚合的状态

#### Scenario: 存在失败任务

- **WHEN** `sync_state` 中存在 `failed` 任务
- **THEN** 查询结果包含失败数量、最近一条失败错误信息和当前状态

#### Scenario: 最早缺失日期跳过停牌日

- **WHEN** 某真实缺口任务的停牌区间覆盖 `2026-12-02`，复牌日为最新交易日 `2026-12-03`
- **THEN** 返回的 `earliestMissingDate` 为 `2026-12-03`

#### Scenario: 只有停牌覆盖任务

- **WHEN** 所有待补任务都被已确认停牌区间覆盖
- **THEN** 返回的 `earliestMissingDate` 为 `null`、`incrementalTaskCount` 为 `0`，同时返回大于 `0` 的 `suspensionCoveredTaskCount` 和对应最早断点

#### Scenario: 停复牌数据不可用

- **WHEN** 停复牌数据状态为 `stale` 或 `unavailable`
- **THEN** 返回的缺失统计按原有口径包含停牌股，`earliestMissingDate` 等于真实缺口任务的最小 `firstMissingDate`，并返回对应的数据状态与最近成功采集时间

### Requirement: 增量原始日线批量预取

系统 SHALL 在 `mode = incremental` 时，对 `MarketIncrementalSummary.realGapTaskKeys` 中的在市证券执行批量预取。每批 MUST 包含不超过 50 只证券，且每批 MUST 只发送一次 `hisHq` 请求。系统 MUST NOT 在 `mode = full` 时使用批量预取。

#### Scenario: 多个真实缺口证券触发批量请求
- **WHEN** 增量更新中有 120 只在市证券属于真实缺口
- **THEN** 系统按请求起点分成至少 3 批，每批发送一次 `hisHq` 请求，网络请求数远小于证券数

#### Scenario: 全量回填不使用批量
- **WHEN** 当前同步任务处于全量回填模式
- **THEN** 系统 MUST NOT 发送批量请求，每只证券仍按原有单股路径下载

### Requirement: 中断的增量任务可恢复

当 `sync_mode = incremental`、`missingLastSuccess = 0` 且存在 pending 日线任务时，系统 SHALL 将其视为可恢复的增量断点，`incremental()` MUST 允许启动，不得因 `countUnfinishedDailyTasks() > 0` 拒绝。系统 MUST 继续按真实缺口分类与批量预取执行，并在启动前清理不再属于真实缺口、但仍为 pending 的日线任务。清理 MUST 只改任务状态，MUST NOT 改变 `last_success_date` 或删除任务行。

当 `sync_mode` 为 `full`、`universe` 或 `null` 时，系统 MUST 保持现有校验：存在未完成日线任务或 `missingLastSuccess > 0` 时拒绝增量。运行中的互斥校验 MUST 保持现状。

#### Scenario: 增量 pending 任务恢复
- **WHEN** `sync_mode` 为 `incremental`，`missingLastSuccess` 为 0，且存在上次未完成的 pending 日线任务，用户点击「继续增量更新」
- **THEN** 系统允许启动 `incremental()`，按真实缺口重新置 pending 并执行批量预取，而不是拒绝或改走全量回填

#### Scenario: 全量模式 pending 仍拒绝增量
- **WHEN** `sync_mode` 为 `full`，且存在 pending 日线任务
- **THEN** 系统拒绝增量启动，提示先完成全量回填

#### Scenario: 全量任务缺少断点时拒绝增量
- **WHEN** 存在 `last_success_date` 为空的日线任务，`missingLastSuccess > 0`
- **THEN** 系统拒绝增量启动，即使 `sync_mode` 为 `incremental`

#### Scenario: 僵死 pending 任务被清理
- **WHEN** `sync_mode` 为 `incremental`，存在 pending 日线任务，但该任务已不在 `realGapTaskKeys` 中
- **THEN** 系统把该任务标记为 success，保留原 `last_success_date`，不写入行情数据

#### Scenario: 停牌覆盖任务清理不推进断点
- **WHEN** `sync_mode` 为 `incremental`，某 pending 任务属于 `suspension_covered`
- **THEN** 系统清除其 pending 状态，但保留原 `last_success_date`；复牌后仍按停牌分类重新进入真实缺口

#### Scenario: 运行中保持互斥
- **WHEN** 调度器正在运行
- **THEN** 系统 MUST 拒绝另一次增量启动，保持现有互斥提示

### Requirement: 所有调度启动前统一清理非真实缺口的 pending 任务

系统 SHALL 在启动行情库调度器之前，按停复牌覆盖分类重新确认 pending 日线任务：增量补跑、中断增量续跑、刷新证券池、重试失败以及任何后续新增入口 MUST 遵循该口径。只有 `realGapTaskKeys` 中的任务允许保持或置为 `pending`；被分类为 `suspension_covered` 的任务 MUST 被置为 `success`，MUST 保留 `last_success_date`，MUST NOT 被调度器领取，MUST NOT 发起任何行情请求。

`sync_mode = full` 的全量回填与全量续跑 MUST NOT 因停牌覆盖跳过任务（用户显式重下历史的语义不能被静默改变），其断点安全由「缺口续拉断点守卫」保证。

停复牌数据状态不是 `ok` 时，系统 MUST NOT 因停牌原因清理或排除任何任务。

#### Scenario: 刷新证券池启动前清理遗留 pending

- **WHEN** `sync_state` 中存在上次运行遗留的 pending 日线任务，该任务当前被判定为 `suspension_covered`，用户点击「刷新证券池」
- **THEN** 系统在启动调度前把该任务置为 `success` 并保留其 `last_success_date`，调度器不领取该任务，不发起行情请求

#### Scenario: 中断增量续跑启动前清理

- **WHEN** `sync_mode` 为 `incremental`，上一次运行中断后留下 pending 的停牌覆盖任务，用户点击「继续增量更新」
- **THEN** 系统在启动调度前清理该任务，断点保持不变

#### Scenario: 全量回填不跳过覆盖任务

- **WHEN** `sync_mode` 为 `full`，某 pending 日线任务被判定为 `suspension_covered`
- **THEN** 系统仍执行该任务（重下历史），但缺口续拉命中停牌守卫时不推进断点

#### Scenario: 停复牌数据不可用时保守保留

- **WHEN** 停复牌数据状态为 `stale` 或 `unavailable`
- **THEN** 系统不清理任何 pending 任务，按原有真实缺口口径继续调度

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

### Requirement: 场内基金与股票使用同一套日线回填与增量任务

系统 SHALL 对 `securities` 中所有 `is_active = 1` 的证券（包括 `type = FUND` 的场内基金）以相同方式生成 `raw_daily` 任务。系统 MUST NOT 因证券类型为基金而跳过任务生成、全量回填、刷新证券池补建或手动增量更新。`sync_state.data_kind` MUST NOT 因基金新增专属枚举；基金任务的断点推进、除权除息判定、复权因子派生、周/月派生、停牌分类、批量预取与失败重试语义 MUST 与股票一致。

#### Scenario: 刷新证券池后基金获得全量任务
- **WHEN** 证券池同步后 `securities` 新增 `588000`（`type = FUND`、`is_active = 1`），用户点击「全量回填」或「刷新证券池」
- **THEN** 系统为 `588000` 生成 `588000:raw_daily` 任务，并从 `19900101` 开始下载全历史原始日线

#### Scenario: 基金纳入手动增量更新
- **WHEN** `588000:raw_daily` 的 `last_success_date` 早于最新交易日，用户点击「增量更新」
- **THEN** 系统按 `last_success_date` 的下一交易日到最新交易日为 `588000` 补跑，请求区间额外包含前一交易日用于因子判定

#### Scenario: 基金任务失败不影响股票
- **WHEN** 某只基金在搜狐 `hisHq` 返回空数据或达到重试上限而任务失败
- **THEN** 该基金沿用现有单证券失败语义，其它股票与基金的任务状态、断点与行情数据保持不变

#### Scenario: 退市基金不参与增量
- **WHEN** 增量扫描到 `is_active = 0` 的基金证券
- **THEN** 系统按退市证券既有规则跳过，不为其生成增量任务

### Requirement: 同步任务执行期间保持主进程可响应

系统 SHALL 在工作池任务之间让出事件循环，使状态查询 IPC、定时器与窗口消息在同步执行期间仍可被处理。即使所有任务都命中缓存并快速完成，系统 MUST NOT 形成持续占用主进程且不处理 I/O 的微任务链。

#### Scenario: 连续快速任务让出事件循环
- **WHEN** 工作池连续执行多个任务，且每个任务都在缓存命中后立即完成
- **THEN** 系统每完成一个任务 MUST 调用事件循环让出点，再领取下一个任务

#### Scenario: 同步运行中可查询状态
- **WHEN** 同步任务正在执行，页面轮询 `market:sync:status`
- **THEN** 系统 MUST 在任务之间的让出点处理该查询并返回当前状态，而不是等全部任务结束后才响应

#### Scenario: 并发上限不回归
- **WHEN** 工作池配置了并发上限 N
- **THEN** 让出事件循环 MUST NOT 改变同时在跑的任务数上限与任务领取顺序

### Requirement: 增量因子刷新只读取必要数据

系统 SHALL 在增量因子刷新时避免读取单只证券的全历史 qfq/hfq 因子。无除权除息事件时，系统 MUST 仅读取库内最近因子值与本次增量区间数据，并沿用最近因子值为新增交易日写入因子；检测到除权除息事件时，系统 MUST 仍按库内原始日线全量重算因子。

#### Scenario: 无除权事件时沿用最近因子
- **WHEN** 某证券增量区间内未检测到除权除息，且库内已有可用因子
- **THEN** 系统只读取最近 qfq/hfq 因子值与增量区间数据，为新增交易日写入沿用因子，MUST NOT 读取并构造该证券全历史因子 Map

#### Scenario: 区间首日发生除权时全量重算
- **WHEN** 某证券增量区间首日发生除权除息，且请求区间包含前一交易日
- **THEN** 系统检测到事件后 MUST 按库内原始日线全量重算因子，并替换该证券历史因子，结果与修正前一致

#### Scenario: 库内无可用因子时全量重算
- **WHEN** 某证券库内没有可用 qfq 或 hfq 因子
- **THEN** 系统 MUST 按库内原始日线全量重算因子，不因缺少最近因子值而跳过

#### Scenario: 因子质量异常口径不变
- **WHEN** 新增交易日的原始收盘价或因子值不可用
- **THEN** 系统 MUST 沿用现有 `buildFactorRows()` 与 `recordIssues()` 口径记录 `factor_invalid`，不阻断原始日线导入

### Requirement: 日线任务支持缺口导航续拉

系统 SHALL 在日线响应为空或早于请求终点时就地续拉，直到追平最新交易日或耗尽预算。续拉请求的起点 MUST 是「有数据的交易日」：日线响应为空时，系统 SHALL 使用日期探针得到 `cursor` 之后第一个有数据的交易日并以其为起点；若该日搜狐仍返回空，系统 SHALL 把探针指针推进到下一个候选日期。系统 MUST NOT 通过在起点之前回退若干天来规避空响应。追平判定 MUST 以「响应最后一根日线等于最新交易日」为准；对于历史交易日，续拉起点等于最新交易日时系统 SHALL 再请求一次，MUST NOT 因起点与终点重合而跳过该日。当最新交易日为本地当天、本地时间早于 17:00 且续拉游标已顶到该交易日时，系统 MUST 在发起单日请求之前结束续拉，MUST NOT 为该日发送请求，也 MUST NOT 因该请求失败而标记任务失败。单只证券的单次任务 SHALL 受续拉请求次数预算与逐日降级窗口预算约束；退市证券（`is_active = 0`）MUST NOT 进入续拉。

在把 `last_success_date` 推进到请求终点之前，系统 SHALL 先判定该任务缺失尾部 `[nextTradingDay(last_success_date), latestTradeDate]` 是否已被已确认停牌区间完全覆盖：命中且停复牌数据状态为 `ok` 时，系统 MUST 保留原 `last_success_date`，MUST NOT 记录该区间内的缺口，也 MUST NOT 把该证券的停牌日标记为数据源缺失。该判定 MUST 同时适用于「区间内没有任何 bar」与「探针确认没有更多可取得数据」两个推进出口，且 MUST 对全量回填与增量补跑保持同一口径。

#### Scenario: 跨缺口续拉
- **WHEN** 某证券请求 `[20180814, 最新交易日]` 返回空
- **THEN** 系统以探针给出的第一个有数据交易日（如 `2018-09-12`）为起点再次请求搜狐，并把响应写入

#### Scenario: 探针日搜狐仍为空
- **WHEN** 探针给出的日期东方财富有数据但搜狐返回空（如 `510090 / 2018-09-10`）
- **THEN** 系统把指针推进到探针轴上的下一个日期，不重复请求同一天，也不因该日为空而判定任务失败

#### Scenario: 追平后结束
- **WHEN** 某次续拉响应的最后一行等于最新交易日
- **THEN** 系统停止续拉，把 `last_success_date` 推进到该日

#### Scenario: 起点与历史最新交易日重合仍需请求
- **WHEN** 续拉起点恰好等于最新交易日，且该交易日不是本地当天（例如上一根日线就是前一交易日，而最新交易日为上一交易日）
- **THEN** 系统仍对该日发起一次请求，只有确认该日无数据后才结束续拉

#### Scenario: 17:00 前跳过当天单日请求
- **WHEN** 最新交易日为本地当天，本地时间早于 17:00，且续拉游标已顶到该交易日
- **THEN** 系统 MUST NOT 对该交易日发起单日请求，直接结束续拉，断点保留在最后一个有数据的交易日，任务不标记为失败

#### Scenario: 17:00 后当天仍按原语义请求
- **WHEN** 最新交易日为本地当天，本地时间为 17:00 或之后，且续拉游标已顶到该交易日
- **THEN** 系统仍对该交易日发起一次请求，按响应结果决定结束续拉或推进断点

#### Scenario: 当日行情尚未发布
- **WHEN** 最新交易日为本地当天，本地时间为 17:00 或之后，且搜狐与日期探针都还没有当天数据
- **THEN** 系统 MUST NOT 记录该日为缺口，MUST NOT 推进 `last_success_date`（保持前一交易日），等待用户下次运行

#### Scenario: 确认没有更多可取得数据
- **WHEN** 日期探针确认缺口之后已无任何有数据的交易日，且该缺失尾部未被已确认停牌区间完全覆盖（如已终止交易）
- **THEN** 系统为剩余区间记录缺口，并把断点推进到最新交易日，避免每次运行重复探测同一缺口

#### Scenario: 停牌覆盖时保留断点
- **WHEN** 探针或逐日探测确认缺口之后没有更多数据，但缺失尾部全部落在已确认停牌区间内
- **THEN** 系统保留原 `last_success_date`，不推进断点，也不为该区间写入数据缺口记录

#### Scenario: 预算耗尽
- **WHEN** 单只证券的续拉请求次数或逐日探测窗口超过预算仍未追平最新交易日
- **THEN** 系统停止续拉，为剩余区间记录缺口并保留断点，任务不标记为失败

### Requirement: 断点停滞的成功任务可自愈

同步服务启动时 SHALL 识别断点停滞的日线任务：`data_kind = 'raw_daily'`、`status = 'success'`、`last_success_date` 落后最新交易日超过阈值，且库内该证券最后一根日线日期等于 `last_success_date`。识别范围 MUST 仅包含在市证券（`is_active = 1`）；退市证券的最后一根日线本就停在退市日，MUST NOT 被重置。命中的任务 SHALL 被置为 `pending` 并保留原 `last_success_date`，由下一次「开始/继续」执行续拉补齐；系统 MUST NOT 清空断点，MUST NOT 删除已写入的日线、因子或派生周期。

在把命中的任务置为 `pending` 之前，系统 SHALL 先按停牌覆盖分类剔除缺失尾部已完全被已确认停牌区间覆盖的证券：这些证券 MUST NOT 被重置为 `pending`，MUST 保持原 `status` 与 `last_success_date`。停复牌数据状态不是 `ok` 时，系统 MUST NOT 剔除任何证券，保持原自愈行为。

#### Scenario: 启动时自愈卡死任务
- **WHEN** 某基金 `last_success_date = 2018-08-13`、库内最后一根日线也是 `2018-08-13`，而最新交易日为 `2026-12-02`
- **THEN** 服务启动后该任务变为 `pending`，用户点击「开始/继续」时从 `2018-08-13` 之后续拉补齐

#### Scenario: 已追平任务不被重置
- **WHEN** 某任务的 `last_success_date` 等于最新交易日
- **THEN** 系统保持其 `success` 状态，不重复置为 `pending`

#### Scenario: 自愈不删除数据
- **WHEN** 自愈把任务置为 `pending`
- **THEN** 该证券已有的 `kline_daily_raw`、`adjust_factors` 与派生周期保持不变

#### Scenario: 停牌覆盖任务不被自愈重置
- **WHEN** 某股票 `last_success_date = 2026-10-12`，停牌区间为 `[2026-10-13, 未复牌)`，最新交易日为 `2026-12-04`，停复牌数据状态为 `ok`
- **THEN** 服务启动后该任务保持 `success` 与 `last_success_date = 2026-10-12`，不被置为 `pending`

#### Scenario: 停复牌数据不可用时仍按原口径自愈
- **WHEN** 停复牌数据状态为 `stale` 或 `unavailable`，某任务命中断点停滞条件
- **THEN** 系统仍把该任务置为 `pending`，不做停牌覆盖剔除

### Requirement: 停牌数据刷新成功后回退误置的 pending 任务

系统 SHALL 在停复牌数据刷新成功且数据状态为 `ok` 后，将当前为 `pending`、且缺失尾部已被已确认停牌区间完全覆盖的日线任务恢复为 `success`。系统 MUST 保持 `last_success_date` 不变，MUST NOT 修改其它 pending 任务，MUST NOT 启动同步调度。若同步控制状态不是 `idle` 或调度器正在运行，系统 MUST NOT 执行该回退。

#### Scenario: 停牌数据刷新后回退误置 pending

- **WHEN** 启动时因停牌数据为 `stale`，某停牌覆盖任务被自愈置为 `pending`，随后停牌刷新成功且数据状态为 `ok`
- **THEN** 该任务恢复为 `success` 且 `last_success_date` 不变，其它 pending 任务保持不变

#### Scenario: 刷新失败不回退

- **WHEN** 停复牌数据刷新失败或刷新后数据状态不是 `ok`
- **THEN** 系统不执行任何任务状态回退

#### Scenario: 同步运行中跳过回退

- **WHEN** 停复牌数据刷新成功，但同步控制状态不是 `idle` 或调度器正在运行
- **THEN** 系统跳过回退，不修改任何任务状态

### Requirement: 被停牌覆盖误推进的断点可自动修复

系统 SHALL 在同步服务启动时识别 `last_success_date` 晚于该证券库内最后一根原始日线的在市日线任务。仅当 `(最后一根日线日期, last_success_date]` 之间的交易日全部被已确认停牌区间覆盖，且停复牌数据状态为 `ok` 时，系统 SHALL 把该任务的 `last_success_date` 修复为库内最后一根原始日线的日期。

修复 MUST 幂等：修复后 `last_success_date` 等于最后一根日线日期，不得再次进入候选。修复 MUST NOT 写入、修改或删除任何行情数据，MUST NOT 删除 `data_quality_issues` 中已写入的缺口记录。停复牌数据状态不是 `ok`，或缺失区间未被停牌区间完全覆盖时，系统 MUST NOT 修复，MUST 保持原断点。

#### Scenario: 长期停牌股断点被误推进后自动修复

- **WHEN** 某股票 `last_success_date = 2026-12-04`，库内最后一根日线为 `2026-10-12`，停牌区间为 `[2026-10-13, 未复牌)`，停复牌数据状态为 `ok`
- **THEN** 服务启动后该任务的 `last_success_date` 被修复为 `2026-10-12`，并记录修复日志

#### Scenario: 修复保留历史缺口记录

- **WHEN** 某任务被修复断点，且此前已写入停牌日的 `gap` 记录
- **THEN** `data_quality_issues` 中这些记录保持不变，不被删除或改写

#### Scenario: 非停牌原因不修复

- **WHEN** 某任务 `last_success_date = 2026-12-04`，库内最后一根日线为 `2026-11-01`，但该区间没有已确认停牌区间覆盖
- **THEN** 系统不修复该断点，保持原值并交由正常续拉处理

#### Scenario: 停复牌数据不可用时不修复

- **WHEN** 停复牌数据状态为 `stale` 或 `unavailable`
- **THEN** 系统不修复任何断点

#### Scenario: 修复幂等

- **WHEN** 某任务已修复完成，服务再次启动
- **THEN** 该任务不再进入候选，`last_success_date` 不再变化

### Requirement: 增量批量预取失败时执行有限重试

系统 SHALL 在增量批量预取的单批 `hisHq` 请求失败时执行有限重试：初始请求之外最多自动重试 3 次，即单批最多发送 4 次请求。每次重试 MUST 经过现有 `limited()` 限速入口，并 MUST 使用基础延迟 1000ms、指数因子 2、上限 60000ms 与 0～500ms 随机抖动的退避计算下次时间；若异常包含 `Retry-After`，MUST 取计算延迟与 `Retry-After` 的较大值。除 `stopped` 停止信号外，系统 MUST NOT 按 HTTP 状态码或错误类型区分是否重试。退避等待 MUST 按不超过 500ms 分段 sleep 并在每段检查 `stopped`；一旦停止，系统 MUST NOT 发起剩余重试或后续批次。系统 SHALL 在每次重试与最终放弃时记录包含批次大小、请求区间、重试序号与错误摘要的日志。重试耗尽或停止后的缓存与失败语义 MUST 与变更前一致：该批证券保持缓存为空，由各任务的单股请求兜底，任务状态机与因子推导规则不变。

#### Scenario: 批次 HTTP 500 后重试成功

- **WHEN** 某批 `hisHq` 请求首次返回 HTTP 500，第二次尝试成功返回有效日线
- **THEN** 系统只重试一次即写入该批缓存，该批证券不被回退到单股请求

#### Scenario: 重试耗尽后回退单股

- **WHEN** 某批请求连续 4 次（初始 + 3 次重试）均失败
- **THEN** 系统停止重试、记录最终放弃日志，该批证券缓存为空并由各任务执行单股兜底

#### Scenario: 所有异常均触发重试

- **WHEN** 某批请求返回 HTTP 404 或响应解析失败
- **THEN** 系统仍按与 HTTP 500 相同的规则执行最多 3 次重试，不因错误类型跳过重试

#### Scenario: 重试请求计入限速

- **WHEN** 某批进入重试流程
- **THEN** 每次重试请求 MUST 经过 `limited()`，相邻 HTTP 请求放行间隔不小于当前配置的最小间隔

#### Scenario: 停止信号中断重试

- **WHEN** 退避等待期间或重试发起前 `stopped` 变为 true
- **THEN** 系统立即放弃剩余重试与后续批次，不再发送新的批量请求

#### Scenario: 重试日志可诊断

- **WHEN** 某批请求失败并进入重试
- **THEN** 日志包含该批证券数、请求起止日期、第几次重试、退避时长与展开后的错误摘要

#### Scenario: 批量重试耗尽后当天单股请求仍被收盘前保护拦截

- **WHEN** 某批请求重试耗尽后回退单股，且最新交易日为本地当天、本地时间早于 17:00、续拉游标已顶到该交易日
- **THEN** 系统 MUST NOT 为当天发起单股单日请求，断点保留在最后一个有数据的交易日，任务不标记为失败

### Requirement: 真实待补任务明细可查询

系统 SHALL 提供无入参只读查询 `market:sync:pending-tasks`，返回全部真实缺口任务明细。明细口径 MUST 与 `market:sync:status` 的 `incrementalTaskCount` 保持一致：只包含在市证券的日线真实缺口任务，MUST 排除被已确认停牌区间覆盖的任务，MUST 排除没有 `last_success_date` 的任务。每条明细 MUST 包含 `taskKey`、`stockCode`、`stockName`、`securityType`、`lastSuccessDate` 与 `firstMissingDate`，其中 `securityType` MUST 取 `STOCK / FUND` 之一或 `null`。明细 MUST 按证券类型分组排序：股票（`STOCK`）在前、基金（`FUND`）在后；组内按 `lastSuccessDate` 升序，相同日期按 `stockCode` 升序。该查询 MUST NOT 发起网络请求、生成任务或启动同步调度；查询异常时 MUST 返回空数组并记录日志，MUST NOT 抛出未处理异常。

#### Scenario: 查询待补任务明细

- **WHEN** 渲染进程调用 `market:sync:pending-tasks`
- **THEN** 系统返回明细数组，元素包含证券代码、名称、类型、最后一次成功日期与缺失起始日

#### Scenario: 股票在前基金在后

- **WHEN** 查询结果同时包含股票和基金的待补任务
- **THEN** 所有股票明细排在基金明细之前，组内按 `lastSuccessDate` 升序、相同日期按 `stockCode` 升序

#### Scenario: 明细数量与状态一致

- **WHEN** `market:sync:status` 返回 `incrementalTaskCount = K`
- **THEN** `market:sync:pending-tasks` 返回的明细条数为 `K`

#### Scenario: 停牌覆盖任务不出现

- **WHEN** 某任务的缺失尾部被已确认停牌区间覆盖
- **THEN** 该任务不出现在明细结果中

#### Scenario: 无待补任务

- **WHEN** 所有在市证券都已追平最新交易日
- **THEN** 查询返回空数组

#### Scenario: 明细查询只读

- **WHEN** 渲染进程多次调用 `market:sync:pending-tasks`
- **THEN** 任务状态、断点与同步控制状态不发生变化，且不产生网络请求

#### Scenario: 查询异常兜底

- **WHEN** 同步服务或行情库在查询期间不可用
- **THEN** 通道返回空数组并记录错误日志，渲染进程收到可处理的返回值而不是未处理异常

