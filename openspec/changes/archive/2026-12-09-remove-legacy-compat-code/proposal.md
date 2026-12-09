## Why

当前系统仍保留多段旧库 / 旧数据模型兼容代码。行情库旧任务口径迁移在当前最新库上没有任何待迁移数据，但其中的因子完整性扫描在当前库上只读复现耗时约 34 秒，属于启动慢的重要来源。项目已确定不再支持旧库用户，继续保留这些兼容路径会增加复杂度、拖慢启动并掩盖当前数据口径。

## What Changes

- 删除行情库“升级到单任务口径”的旧库迁移逻辑，包括 `migrateToSingleDailyTask()`、`purgeLegacyDailyTasks()` 与 `listStocksWithIncompleteFactors()`。
- 将运行时 `MarketDataKind` 收敛到当前口径 `active_codes / delisted_codes / calendar / raw_daily`，删除 `qfq_daily / hfq_daily` 的类型、查询、标签与展示兼容。
- 删除 `main.log / main.old.log` 到按天日志文件的存量迁移逻辑。
- 删除 AppConfig 顶层旧 `ma.lines` 到 `indicators.ma` 的兼容回退。
- 清理不再承载行为语义的旧引擎/API 兼容残留，包括 sql.js 命名兼容说明和 `readPatternSimilarityHits()` 的旧 `db` 参数。
- 不修改数据库 schema、不新增迁移、不删除现有 `user_version` 迁移框架；也不改变行情下载、因子推导、停牌分类和日志轮转的新口径。

## Capabilities

### New Capabilities

- 无

### Modified Capabilities

- `market-data-sync`: 移除“升级后按单任务口径继续已有回填”的旧库迁移要求，并明确运行时任务类型只保留单任务口径。
- `daily-log-files`: 移除启用按天日志时的存量 `main.log / main.old.log` 迁移要求。
- `kline-technical-indicators`: 移除旧配置 `ma.lines` 读取迁移要求。

## Impact

- 主进程：`electron/services/marketDataSyncService.ts`、`electron/services/marketRepository.ts`、`electron/services/marketSyncPolicy.ts`、`electron/services/logService.ts`、`electron/index.ts`、`electron/database.ts`、`electron/sqliteEngine.ts`、`electron/services/analysisService.ts`。
- 渲染层：`src/views/MarketDataView.vue` 的旧任务类型标签。
- 共享类型：`shared/types/index.ts` 的 `MarketDataKind`。
- IPC：`analysis:pattern-similarity:hits` 主进程调用参数收敛；对外 API 形状不变。
- 数据库：无 schema 变更、无新增迁移；当前最新口径的行为不变。
- 测试：删除旧迁移用例，更新受类型与签名调整影响的用例。
- 预期效果：消除行情库旧口径迁移的启动期重扫描，降低代码复杂度。
