## REMOVED Requirements

### Requirement: 系统支持全市场全历史回填

**Reason**: 全量回填依赖 `sync_state` 任务表与调度器；任务体系整体下线后该入口不存在落点，能力改由 K 线区间更新承担。
**Migration**: 在「K线查看 → 行情更新」选择全市场 + 在市范围，手工把起始日设为 `1990-01-01` 执行同一份历史数据拉取，见 `market-kline-update` 的「区间更新是全市场日线补录的唯一入口」。

### Requirement: 全量回填由用户显式启动并幂等生成任务

**Reason**: 任务生成（`market:sync:start` + `bootstrapFullBackfill` + `ensureDailyTasksForAllSecurities`）随任务体系删除。
**Migration**: 首次建库改为在「行情更新」tab 手动执行全市场历史区间更新；重复执行幂等，无任务行。

### Requirement: 系统支持手动刷新证券池

**Reason**: `market:sync:refresh-universe` 与 `active_codes` / `delisted_codes` 市场级任务删除，名录刷新早已有直连通道。
**Migration**: 使用股票列表页「更新股票列表」（`market:securities:refresh`），见 `securities-universe-direct-refresh`。

### Requirement: 失败任务重试不影响已完成股票

**Reason**: `market:sync:retry-failed`、`failed` 任务状态与重试队列删除。
**Migration**: 区间更新失败只在结果中列出失败证券，不排队；对同一区间重跑即可覆盖，见 `market-kline-update`。

### Requirement: 系统支持手动触发的增量补跑

**Reason**: 增量补跑按 `last_success_date` 计算缺口并操作 `sync_state`，任务表删除后无数据来源。
**Migration**: 日常补齐改为在「行情更新」tab 选择最近区间执行；用户自行决定区间，见 `market-kline-update`。

### Requirement: 全量回填与增量更新互斥

**Reason**: 两种模式都不再存在，互斥语义无对象。
**Migration**: 区间更新只保留进程内单飞（重复点击拒绝），见 `market-kline-update` 的「更新请求的并发互斥」。

### Requirement: 同步任务持久化并支持断点续跑

**Reason**: 断点持久化载体 `sync_state` 删除，`recover()` 与启动恢复钩子一并删除。
**Migration**: 无替代；区间更新中断后需对同一区间重跑，已写入数据保留且幂等。

### Requirement: 行情库 K 线下载使用搜狐数据源

**Reason**: 本条约束的实现仍在区间更新路径中，但表述绑定「全量回填与增量下载」及任务失败语义，需要以能力现状重新表述。
**Migration**: 数据源、请求参数、GBK 解码与因子本地推导约束改由 `market-kline-update` 的「更新复用行情库的数据源与空白间隔处理」承载。

### Requirement: 同步限速与失败退避可配置

**Reason**: 限速保留，但「任务自动重试 3 次 + `next_retry_at` 退避」随任务体系删除，`sync_rps` / `sync_concurrency` 控制键也一并清理。
**Migration**: 限速继续由区间更新复用（默认 3 req/s、并发 10）；失败不再排期，见 `market-kline-update`。

### Requirement: 因子由原始日线单次推导，周/月缓存仅依赖原始日线

**Reason**: 语义与区间更新一致，但正文以「日线任务 / 单任务成功」表述，需按新入口重述。
**Migration**: 推导规则不变，改由 `market-kline-update` 的「更新后按行情库口径完成后续计算」承载。

### Requirement: 质量异常记录但不阻断导入

**Reason**: 异常类型与幂等口径不变，但正文包含「任务重跑」表述，需按区间更新重述。
**Migration**: 缺口/OHLC/因子异常记录继续在区间更新中执行，见 `market-kline-update` 的「更新后按行情库口径完成后续计算」。

### Requirement: 同步状态可查询

**Reason**: `market:sync:status` 与 `MarketSyncStatus` 删除，状态聚合依赖 `sync_state` 与 `meta.sync_control_state`。
**Migration**: 无替代；区间更新只通过进度事件展示当前批次与结果，见 `market-kline-update` 的「更新进度按范围展示」。

### Requirement: 增量原始日线批量预取

**Reason**: 本条绑定 `mode = incremental` 与真实缺口任务键，任务体系删除后失效。
**Migration**: 批量预取继续服务区间更新，见 `market-kline-update` 的「全市场更新先批量预取」。

### Requirement: 中断的增量任务可恢复

**Reason**: 依赖 `sync_mode` 控制键与 pending 任务恢复，两者均删除。
**Migration**: 无替代；中断后重跑区间。

### Requirement: 所有调度启动前统一清理非真实缺口的 pending 任务

**Reason**: pending 任务与停牌覆盖分类随任务体系删除。
**Migration**: 无替代；区间更新按用户指定区间执行，不读取缺口分类。

### Requirement: 中断的增量续跑复用批量预取

**Reason**: 续跑入口不存在。
**Migration**: 无替代；重跑同一区间时仍走批量预取。

### Requirement: 批量请求区间基于真实缺口

**Reason**: 批次起点由 `firstMissingDate` 决定，任务表删除后无此数据。
**Migration**: 批次区间改为由用户请求的 `startDate` / `endDate` 划分，见 `market-kline-update` 的「全市场更新先批量预取」。

### Requirement: 批量响应按证券拆分并保留因子判定数据

**Reason**: 响应拆分与因子锚点规则本身仍适用，但正文以任务 `firstMissingDate` 描述起点，需按区间更新重述。
**Migration**: 拆分与锚点规则改由 `market-kline-update` 承载（写入起点为 `startDate`，锚点为库内更早的最后一根日线或日历前一交易日）。

### Requirement: 退市隔离与单股回退

**Reason**: 正文以「批次」「任务失败」描述，且退市证券现在通过 `universe = 'delisted'` 单独范围更新。
**Migration**: 退市证券使用 `scope = 'market' + universe = 'delisted'` 更新；批量失败逐只回退规则见 `market-kline-update`。

### Requirement: 批量能力开关与入口兼容

**Reason**: 正文要求「`market:sync:incremental` 通道与增量更新按钮保持不变」，该通道与按钮已删除。
**Migration**: `SOHU_BATCH_ENABLED` 开关继续服务区间更新；入口改为「行情更新」tab，见 `market-kline-update`。

### Requirement: 场内基金与股票使用同一套日线回填与增量任务

**Reason**: 正文以任务生成、`sync_state.data_kind` 与基金任务断点表述，任务表删除后失效。
**Migration**: 场内基金与股票继续使用同一套区间更新流程（名录查询 → 逐只更新），见 `market-kline-update`。

### Requirement: 同步任务执行期间保持主进程可响应

**Reason**: 工作池任务之间让出事件循环的实现随调度器删除；区间更新是 `await` 单链路，不在主进程内形成微任务风暴。
**Migration**: 区间更新期间进度事件与其它 IPC 仍可处理，见 `market-kline-update` 的「更新进度按范围展示」。

### Requirement: 增量因子刷新只读取必要数据

**Reason**: 语义保留，但正文以「增量」表述，需按区间更新重述。
**Migration**: 区间内无除权事件时沿用最近因子，检测到事件后全量重算，见 `market-kline-update` 的「更新后按行情库口径完成后续计算」。

### Requirement: 日线任务支持缺口导航续拉

**Reason**: 缺口续拉依赖任务断点、续拉预算与 `collectBarsWithResume`，随调度内核删除。
**Migration**: 区间内空白间隔由区间更新自带的日期探针与逐日探测处理，见 `market-kline-update` 的「更新复用行情库的数据源与空白间隔处理」。

### Requirement: 断点停滞的成功任务可自愈

**Reason**: `healStalledDailyTasks` 与其构造期调用删除。
**Migration**: 无替代；需要修正的证券用区间更新重跑。

### Requirement: 停复牌刷新不修改任务状态

**Reason**: `sync_state` 表不存在，本条约束失去对象；停复牌刷新只写停牌事件表的语义保留在 `securities-directory-ui` 与 `market-suspension-tracking`。
**Migration**: `market:suspension:refresh` 的行为不变，只是不再存在可修改的任务表。

### Requirement: 被停牌覆盖误推进的断点可自动修复

**Reason**: `repairSuspensionAdvancedBreakpoints` 与启动期调用删除。
**Migration**: 无替代；受影响证券用区间更新重跑修正。

### Requirement: 增量批量预取失败时执行有限重试

**Reason**: 有限重试服务于增量预取批次，批次来源已改为用户区间。
**Migration**: 批量预取的重试语义随「全市场更新先批量预取」保留，见 `market-kline-update`。

### Requirement: 真实待补任务明细可查询

**Reason**: `market:sync:pending-tasks` 与 `MarketPendingTaskItem` 删除。
**Migration**: 无替代；缺口不可再查询，用户通过选择区间自行补齐。
