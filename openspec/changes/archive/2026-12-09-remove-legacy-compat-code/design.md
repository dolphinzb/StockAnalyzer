## Context

行情库当前口径已经是每只证券一个 `raw_daily` 任务，前复权与后复权因子由同一批原始日线本地推导。当前 `market_data.db` 的 `sync_state` 只包含 `active_codes / delisted_codes / calendar / raw_daily`，没有 `qfq_daily / hfq_daily` 任务，且 `user_version = 3`。

但运行时仍保留旧口径迁移：`migrateToSingleDailyTask()` 会先调用 `purgeLegacyDailyTasks()`，再执行 `listStocksWithIncompleteFactors()`。后者在当前库上虽然没有命中数据，但只读复现耗时约 34 秒，属于启动阶段的重要开销。除此之外，日志文件布局、旧版 MA 配置、部分内部签名与注释也保留了对旧形态的兼容。

项目已决定不再支持旧库用户。`defer-market-sync-startup-recovery` 已修订为只处理恢复与断点修复，不再承担旧口径迁移；本变更独立负责删除旧兼容代码。

## Goals / Non-Goals

**Goals:**

- 删除行情库旧任务口径迁移及其运行时类型、查询与展示兼容。
- 删除旧日志文件迁移。
- 删除旧版顶层 MA 配置兼容。
- 清理无行为语义的旧引擎/API 兼容残留。
- 消除旧口径迁移在当前库上的无意义重扫描。

**Non-Goals:**

- 不改变行情下载、原始日线写入、因子推导、周/月派生、停牌分类、失败重试等新口径。
- 不修改数据库 schema，不新增迁移，不重建 `sync_state`。
- 不删除 `user_version` 迁移框架；它继续负责新库初始化与未来 schema 演进。
- 不处理外部数据源的 JSONP / 字段别名兼容；那是外部接口兼容，不是旧库兼容。
- 不改变 IPC 通道名称和渲染层 API 形状。

## Decisions

### 1. 直接删除行情库旧口径迁移

删除 `migrateToSingleDailyTask()` 及其构造函数调用；同时删除 `purgeLegacyDailyTasks()` 与 `listStocksWithIncompleteFactors()`。不再尝试延后执行或按天跳过，因为旧库用户已不在支持范围内。

`repairSuspensionAdvancedBreakpoints()` 与 `healStalledDailyTasks()` 属于当前口径的自愈逻辑，不在本变更删除；其执行时机由 `defer-market-sync-startup-recovery` 单独处理。

### 2. 运行时类型收敛到当前口径

将 `MarketDataKind` 收敛为：

```text
active_codes
delisted_codes
calendar
raw_daily
```

同步收敛 `DATA_KIND_LABELS`、行情库页面标签、失败任务映射以及相关仓储查询。`marketSyncPolicy.ts` 不再重复声明 `MarketDataKind`，改为从 `shared/types/index.ts` 导入并重导出，只保留单一枚举定义；`MarketDataView.vue` 的本地 `KIND_LABELS` 与主进程 `DATA_KIND_LABELS` 是两份独立维护的标签表，需要分别收敛，避免渲染层继续认识旧任务类型。

不新增数据库 schema 迁移。`sql/market-migrations/001_init.sql` 的 `CHECK` 约束仍包含旧枚举值，这是历史 schema 事实；当前运行时不再生成或查询这些值。若未来确需收紧约束，应另起 schema 演进变更。

### 3. 删除旧日志文件迁移

删除 `migrateLegacyLogs()`、`LegacyLogMigrationResult`、`LEGACY_LOG_FILES` 及其在应用启动时的调用。按天日志文件本身、跨天切换和 30 天清理逻辑保持不变。

已存在的旧 `main.log` / `main.old.log` 文件不由新代码处理；它们只是磁盘上的遗留文件，不影响日志写入路径。

### 4. 删除旧配置 MA 兼容

`mergeWithDefaultConfig()` 不再接受顶层 `ma.lines` 回退；`normalizeIndicatorsConfig()` 只读取 `indicators`。当前配置已是新结构，顶层 `ma` 删除后行为不变。

指标配置的逐字段校验、坏值回落和副图裁剪逻辑保持不变。

### 5. 清理纯代码签名与命名残留

- 从 `readPatternSimilarityHits()` 参数中删除未使用的 `db` 字段，`analysis:pattern-similarity:hits` handler 与测试同步收敛；preload 对外 API 仍是 `getHits(query)`。
- 将 `sqliteEngine.ts` 的 `QueryExecResult` 改名为 `SqlQueryResult`，删除 sql.js 兼容描述；结构仍为 `columns + values`，避免一次性改变业务层访问方式。
- 保留 `getRowsModified()`、`export()` 等仍被备份、统计和事务路径使用的引擎原语。

## Risks / Trade-offs

- **[未来 schema 不完全收紧]** `sync_state` 的 CHECK 约束仍允许 `qfq_daily / hfq_daily`。→ 运行时类型已删除，不会生成这些值；如需强约束可另起 schema 变更。
- **[旧文件残留]** 删除迁移代码后，磁盘上的旧 `main.log / main.old.log` 不会被重命名。→ 仅影响人工回看路径，不影响当前日志功能。
- **[残留旧任务行未过滤]** 删除自动清理后，若安装库仍残留 `qfq_daily / hfq_daily` 任务行，不按 `data_kind` 过滤的 `countTasks()` 与 `listFailedTasks()` 会放大任务总数，或在失败任务表出现无法映射标签的旧类型。→ 发布前确认目标库无残留；如需兜底，可在查询中限定当前任务类型。
- **[误删非旧库兼容]** 外部数据源兼容和迁移框架容易与旧库兼容混淆。→ 本变更明确排除 JSONP / 字段别名兼容和 `user_version` 迁移框架。
- **[类型收窄影响面]** `MarketDataKind` 是共享类型，删除枚举值会暴露所有隐式依赖。→ 通过 typecheck、既有测试和受影响用例更新兜底。

## Migration Plan

1. 合并本变更前，确认目标安装库已处于当前任务口径；当前开发库已确认无旧任务行。若其它安装环境存在残留 `qfq_daily / hfq_daily` 行，升级前用数据库工具手工清理，本变更不提供自动清理。
2. 删除运行时旧兼容代码与对应测试。
3. 发布后，新启动路径不再执行旧口径迁移、旧日志迁移或旧配置 MA 回退。
4. 无数据库迁移；回滚时恢复被删除的代码即可。

## Open Questions

无阻塞问题。
