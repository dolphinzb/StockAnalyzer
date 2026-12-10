# Spec: 证券行业数据

**Capability**: security-industry-data  
**Status**: Active  
**Last Updated**: 2026-12-07

## Purpose

本规格定义全市场证券行业分类数据的存储形态、数据来源与采集语义：行业以可空列形式存在主数据表、来源固定为东方财富 F10、区分「确认无行业」与「疑似临时失败」、限速与指数退避、连续失败中止、断点续传与取消、覆盖率与陈旧统计，以及「只覆盖个股、退市标的允许跳过」的边界。行业数据为单字段当前值覆盖式更新，不保留历史版本。
## Requirements
### Requirement: 证券行业以可空列形式存储在主数据表

系统 SHALL 在 `securities` 表上提供 `industry`、`industry_source`、`industry_synced_at` 三列，全部允许为空。`industry` SHALL 保存数据源返回的行业原文（东财 F10 返回三级全路径，如「食品饮料-饮料-白酒」），系统 MUST NOT 拆分、拼接或推断不存在的分级。系统 SHALL NOT 为行业数据单独建表，也 SHALL NOT 修改任何既有列的语义。升级后的存量库中这三列 MUST 为 `NULL`，且既有查询 MUST NOT 因新增列而改变结果。

#### Scenario: 存量库升级后行业为空
- **WHEN** 已有数据库升级到新版本并执行迁移
- **THEN** 所有既有 `securities` 记录的 `industry` / `industry_source` / `industry_synced_at` 均为 `NULL`
- **AND** 既有 K 线、复权、证券池查询结果与升级前一致

#### Scenario: 行业数据可被直接查询
- **WHEN** 某标的行业已同步
- **THEN** 可通过 `securities.industry` 直接读取，无需 JOIN 其他表

### Requirement: 行业数据来源为东财分类且仅保存当前值

系统 SHALL 从东方财富 F10 公司概况接口（`emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/PageAjax`）的 `jbzl[0].EM2016` 字段获取行业分类，`industry_source` 固定写 `'eastmoney-f10'`。系统 MUST NOT 混用其它来源（如 push2 `f127`）写入同一列，避免同一行业存成两种字符串而破坏「同行业」的相等判定。系统 SHALL NOT 保存行业的历史版本，SHALL NOT 声称可还原"历史某时点的行业归属"。解析结果为空或无法识别时，系统 MUST NOT 写入推测值。

#### Scenario: 响应结构异常不写脏数据
- **WHEN** 接口返回的响应缺少 `jbzl` 结构或缺少 `EM2016` 字段
- **THEN** 该标的行业列保持原值不变
- **AND** 状态表记录为 `failed`，进入可重试队列

#### Scenario: 行业来源可追溯
- **WHEN** 任一标的行业同步成功
- **THEN** `industry_source` 为 `'eastmoney-f10'`，`industry_synced_at` 为本次同步时间戳

### Requirement: 确认无行业与疑似临时失败必须区分

系统 SHALL 把单只标的的结果归入以下两类之一，且必须可区分：

- **确认无行业**：接口正常返回公司概况（`jbzl` 数组非空）且行业字段**明确指出为空**（空字符串或占位值）。此类记 `skipped`，不重试。
- **疑似临时失败**：响应缺少 `jbzl` 结构、缺少 `EM2016` 字段、超时/网络错误、响应非 JSON。此类记 `failed`，可重试。

系统 MUST NOT 把疑似临时失败记为 `skipped`，否则该标的需要全量重刷才能修正。

#### Scenario: 明确空值记为 skipped
- **WHEN** 接口返回 `{"jbzl":[{"EM2016":""}]}`
- **THEN** 状态记为 `skipped`，不进入重试队列

#### Scenario: 缺少 jbzl 结构记为 failed
- **WHEN** 接口返回 `{"fxxg":[]}`，没有 `jbzl` 数组
- **THEN** 状态记为 `failed`，进入可重试队列

#### Scenario: 缺少行业字段记为 failed
- **WHEN** 接口返回 `{"jbzl":[{"CORPROFILE":"x"}]}`，没有 `EM2016`
- **THEN** 状态记为 `failed`，而不是 `skipped`

### Requirement: 连续失败时中止同步以避免加剧风控

系统 SHALL 统计连续失败次数。`success` 与 `skipped` 均视为"接口仍可正常响应"，MUST 将计数归零。当连续失败达到 15 只时，系统 MUST 立即停止领取新任务并中止本次同步，保留已完成的结果，未处理的标的状态 SHALL 保持待处理以便续跑。系统 SHALL 在同步状态中暴露中止原因供页面提示。

中止后系统 MUST NOT 在本次同步内继续发起任何请求（包括剩余标的的首轮请求与重试）。

#### Scenario: 连续失败触发中止
- **WHEN** 连续 15 只标的在各自重试后仍失败
- **THEN** 本次同步立即结束，不再发起新请求
- **AND** 状态中的中止原因为「疑似被数据源限流」

#### Scenario: 成功重置计数
- **WHEN** 已连续 10 只失败，第 11 只同步成功
- **THEN** 连续失败计数归零

#### Scenario: 跳过也重置计数
- **WHEN** 某只标的返回 `skipped`（接口正常响应但无行业）
- **THEN** 连续失败计数归零，因为接口本身仍可用

#### Scenario: 中止后可续跑
- **WHEN** 中止后再次触发同步
- **THEN** 未处理的标的仍为待处理状态，从断点继续

### Requirement: 支持仅重试临时失败的标的

系统 SHALL 提供只处理 `failed` 标的的重试能力。该能力 MUST 跳过 `success` 与 `skipped` 标的，MUST NOT 触发全量重刷。

#### Scenario: 重试只覆盖失败项
- **WHEN** 库中存在 10 个成功、3 个跳过、2 个失败的标的，用户触发重试
- **THEN** 只请求那 2 个失败标的

#### Scenario: 跳过的标的不会被重试
- **WHEN** 全部 `failed` 标的重试成功后再次触发重试
- **THEN** 不发起任何请求，`skipped` 标的仍保持 `skipped`

### Requirement: 刷新证券池后自动补齐新增标的的行业

当用户触发刷新证券池时，系统 SHALL 在证券池任务完成后自动以 `missing` 模式补齐行业，无需用户额外操作。若证券池刷新本身失败，系统 MUST NOT 触发行业补齐。补齐过程 MUST NOT 覆盖已同步标的的行业值。

#### Scenario: 刷新证券池完成后自动补行业
- **WHEN** 用户点击刷新证券池，且该次刷新新增了 12 只证券
- **THEN** 刷新完成后自动发起 `missing` 模式补齐，只有新增的 12 只产生请求

#### Scenario: 证券池刷新失败不触发
- **WHEN** 刷新证券池返回失败
- **THEN** 不发起任何行业请求

#### Scenario: 已同步行业不被刷新覆盖
- **WHEN** 证券池刷新命中了 5000 只已同步标的
- **THEN** 它们的 `industry` 值保持不变

### Requirement: 同步支持补齐缺失与全量重刷两种模式

系统 SHALL 支持 `mode = 'missing'` 与 `mode = 'all'`。`missing` 模式 SHALL 只处理行业为空或状态非 `success` 的标的；`all` 模式 SHALL 重刷全部标的并覆盖已有值。默认模式 MUST 为 `missing`。

#### Scenario: 默认补齐模式
- **WHEN** 用户发起同步且未指定模式
- **THEN** 只请求行业缺失或上次失败的标的，已成功的标的不重复请求

#### Scenario: 全量重刷
- **WHEN** 用户以 `mode = 'all'` 发起同步
- **THEN** 全部标的重新请求并写入最新行业值

### Requirement: 同步请求受限速与退避重试约束

系统 SHALL 以单并发方式请求行业接口，相邻两次请求的间隔 SHALL 在 1 秒到 2 秒之间随机取值，MUST NOT 以固定节奏连续发起请求。单只标的失败后 SHALL 按指数退避重试，最多重试 3 次；仍失败 SHALL 记录为 `failed` 并继续处理后续标的，MUST NOT 中断整批同步。

#### Scenario: 失败不阻塞整批
- **WHEN** 同步过程中某只标的连续失败 3 次
- **THEN** 该标的被标记 `failed` 并记录 `last_error`
- **AND** 后续标的继续处理

#### Scenario: 重试次数上限
- **WHEN** 某标的已重试 3 次仍失败
- **THEN** 不再自动重试，状态为 `failed`

### Requirement: 同步支持断点续传与进程重启恢复

系统 SHALL 保证同一标的不被重复成功处理：已完成 `success` 的标的在 `missing` 模式下 MUST 被跳过。系统 SHALL 在应用启动或同步开始时把残留的 `running` 状态重置为待处理状态，使中断后的同步可继续。

#### Scenario: 中断后续跑
- **WHEN** 同步在已处理 2000 只时被中断，随后重新发起 `missing` 模式同步
- **THEN** 只处理剩余未成功的标的
- **AND** 已成功的 2000 只不重复请求

#### Scenario: 残留运行状态被重置
- **WHEN** 应用进程在同步过程中退出并重新启动
- **THEN** 状态表中残留的 `running` 记录被视为待处理，不再永久占用

### Requirement: 行业同步只覆盖个股

行业分类只对个股有意义，场内基金（ETF / LOF / REITs）没有公司概况。系统 SHALL 在筛选待处理标的时排除 `type = 'FUND'` 的证券，MUST NOT 为其发起行业请求，也 MUST NOT 写入同步状态记录。覆盖率统计 SHALL 以个股总数为分母，基金 MUST NOT 计入总数、缺失数与陈旧数。

#### Scenario: 基金不发起请求
- **WHEN** 库中有场内基金与个股，触发行业补齐
- **THEN** 只对个股发起请求，基金一条请求都不发
- **AND** 基金不产生 `failed` / `skipped` 状态记录

#### Scenario: 覆盖率分母只算个股
- **WHEN** 查询行业覆盖率
- **THEN** 总数等于个股数，不含场内基金

### Requirement: 退市标的同样纳入同步且允许跳过

系统 SHALL 对 `is_active = 0` 的退市标的同样尝试获取行业。当接口无法查询到退市标的行业时，系统 MUST 记录为 `skipped` 并计入覆盖率，MUST NOT 视为失败，也 MUST NOT 持续重试。

#### Scenario: 退市标的跳过
- **WHEN** 某退市标的的行业接口返回空结果
- **THEN** 状态为 `skipped`，`last_error` 说明为未查询到
- **AND** 该标的不进入失败重试队列

### Requirement: 提供覆盖率与陈旧状态

系统 SHALL 提供覆盖率统计，至少包含总数、成功数、失败数、跳过数、缺失数与上次同步时间。系统 SHALL 把 `industry_synced_at` 超过 180 天的标的计为陈旧，并披露陈旧数量。

#### Scenario: 覆盖率可查
- **WHEN** 用户查询行业同步状态
- **THEN** 返回总数、成功、失败、跳过、缺失与上次同步时间

#### Scenario: 陈旧计数
- **WHEN** 有 120 只标的的最后同步时间早于 180 天前
- **THEN** 覆盖率中的陈旧数量为 120

### Requirement: 同步可取消且返回已完成部分

系统 SHALL 允许取消进行中的行业同步。取消后系统 MUST 保留已写入的行业数据与状态，并 MUST 让后续同步能够从断点继续。

#### Scenario: 取消保留已完成部分
- **WHEN** 用户在同步进度 40% 时取消
- **THEN** 已成功的标的行业值保留在库中
- **AND** 同步状态变为未运行，剩余标的仍为待处理

### Requirement: 同步状态可对外查询

系统 SHALL 提供查询接口，返回是否正在运行、当前模式、已处理数、总数、开始时间与覆盖率。系统 SHALL NOT 通过事件推送进度，进度 SHALL 由调用方轮询查询接口获得。

#### Scenario: 运行中状态
- **WHEN** 同步进行到 1200/5000
- **THEN** 查询接口返回 `running = true`、`processed = 1200`、`total = 5000`

#### Scenario: 空闲状态
- **WHEN** 同步未运行
- **THEN** 查询接口返回 `running = false`，并仍返回最新覆盖率

### Requirement: 股票列表更新触发的行业补齐为无状态直连写入
本要求仅适用于股票列表页「更新股票列表」所触发的行业补齐；既有 `market:industry:sync` 通道的行为不变。系统 SHALL 在证券名录更新完成后，直接从 `securities` 表读取 `type = 'STOCK' AND industry IS NULL` 的标的，逐只下载行业并写回 `securities` 的 `industry`、`industry_source`、`industry_synced_at` 列。该路径 MUST NOT 读写 `security_industry_sync_state` 表，MUST NOT 创建任务、MUST NOT 维护重试队列或断点、MUST NOT 提供状态查询与取消接口。

#### Scenario: 只补齐本地缺失行业
- **WHEN** 股票列表更新完成且库中存在行业为空的个股
- **THEN** 系统只请求这些个股，把行业原文与来源 `eastmoney-f10` 写入 `securities`，并返回本次写入条数

#### Scenario: 不读写行业状态表
- **WHEN** 直连行业补齐执行成功或某只标的失败
- **THEN** `security_industry_sync_state` 表不发生任何插入或更新，失败标的仅记录日志，不产生 `failed` / `skipped` 状态

#### Scenario: 失败标的下次自然重试
- **WHEN** 某只标的因网络或响应异常未写入行业
- **THEN** 其 `industry` 保持为空，下一次「更新股票列表」时再次被纳入请求

#### Scenario: 接口确认无行业
- **WHEN** 行业接口正常返回但行业字段为空或为占位值
- **THEN** 系统不写入推测行业，记录日志，该标的因行业仍为空可能在下次更新中被再次请求

#### Scenario: 基金不参与直连补齐
- **WHEN** 库中存在 `type = 'FUND'` 的证券
- **THEN** 系统不为其发起行业请求，也不写入行业字段

