## 1. 行情库旧任务口径清理

- [x] 1.1 从 `electron/services/marketDataSyncService.ts` 删除 `migrateToSingleDailyTask()`、其构造函数调用及相关 import。
- [x] 1.2 从 `electron/services/marketRepository.ts` 删除 `purgeLegacyDailyTasks()` 与 `listStocksWithIncompleteFactors()`。
- [x] 1.3 将 `shared/types/index.ts` 的 `MarketDataKind` 收敛为 `active_codes / delisted_codes / calendar / raw_daily`；`electron/services/marketSyncPolicy.ts` 改为从 `shared/types` 导入并重导出该类型，不再重复声明。
- [x] 1.4 同步收敛两处独立维护的标签表：`electron/services/marketSyncPolicy.ts` 的 `DATA_KIND_LABELS` 与 `src/views/MarketDataView.vue` 的本地 `KIND_LABELS`，分别删除 `qfq_daily / hfq_daily` 条目。
- [x] 1.5 将 `marketRepository.ts` 中日线任务统计、汇总与列表查询从 `raw_daily/qfq_daily/hfq_daily` 收敛为 `raw_daily`；同时检查不按 `data_kind` 过滤的 `countTasks()` 与 `listFailedTasks()`，确认残留旧任务行不会放大任务总数或出现在失败任务表。
- [x] 1.6 更新或删除依赖旧口径迁移、旧任务类型与旧任务行的单测（如 `tests/unit/marketSync.test.ts` 中构造 `qfq_daily / hfq_daily` 任务行的用例），确保类型检查暴露的引用全部收敛。

## 2. 旧日志文件迁移清理

- [x] 2.1 从 `electron/services/logService.ts` 删除 `migrateLegacyLogs()`、`LegacyLogMigrationResult` 与 `LEGACY_LOG_FILES`，同步删除不再使用的 `renameSync` / `statSync` import，并更新模块头注释中关于存量迁移的职责说明。
- [x] 2.2 从 `electron/index.ts` 删除启动阶段对 `migrateLegacyLogs()` 的调用、结果日志输出与相关 import。
- [x] 2.3 更新 `tests/unit/logService.test.ts`，删除 `migrateLegacyLogs` 相关用例。

## 3. 旧配置 MA 兼容清理

- [x] 3.1 从 `electron/database.ts` 的 `normalizeIndicatorsConfig()` 删除顶层 `ma.lines` 回退参数与 `source.ma` 兼容逻辑。
- [x] 3.2 更新 `mergeWithDefaultConfig()` 调用点，确保只读取 `indicators`。
- [x] 3.3 更新 `tests/unit/configAndPagination.test.ts`，删除旧 MA 迁移和旧/新 MA 并存用例，保留默认 MA、非法值回落与副图裁剪用例。

## 4. 内部 API 与引擎兼容清理

- [x] 4.1 从 `electron/services/analysisService.ts` 的 `PatternSimilarityHitsOptions` 中删除 `db` 字段，并同步更新 `electron/index.ts` 与 `tests/unit/analysis/analysisService.test.ts` 的调用。
- [x] 4.2 将 `electron/sqliteEngine.ts` 的 `QueryExecResult` 改名为 `SqlQueryResult`，删除 sql.js 兼容说明，保留 `columns + values` 结构。
- [x] 4.3 复核 `sqliteEngine.ts` 中仍被备份、事务和变更统计使用的 `export()`、`getRowsModified()`，确认不在本变更中误删。

## 5. 测试与验收

- [x] 5.1 运行 `npm test`、`npm run typecheck` 与 `npm run lint`，修复类型收窄和签名调整引入的失败。
- [x] 5.2 全仓搜索 `qfq_daily`、`hfq_daily`、`migrateToSingleDailyTask`、`purgeLegacyDailyTasks`、`listStocksWithIncompleteFactors`、`migrateLegacyLogs`、`legacyMigration`、`QueryExecResult`，确认运行时代码无残留；SQL 历史迁移文件中的旧枚举值允许保留。
- [x] 5.3 生产构建启动后检查日志：不再出现旧口径迁移、旧日志迁移或旧配置 MA 迁移日志。
- [x] 5.4 回归验证行情库全量回填、增量更新、失败重试、任务计数展示、按天日志、指标配置读取，以及形态相似度命中明细分页读取行为不变。
- [x] 5.5 归档时同步修订 `openspec/specs/daily-log-files/spec.md` 的 Purpose，删除“启用按天分文件时对存量 `main.log` / `main.old.log` 的迁移”描述。
