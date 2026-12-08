## 1. 前置验证与依赖解耦

- [x] 1.1 写一个 10 行探针：在 `worker_threads` 中 `require('better-sqlite3')`，以 `readonly: true` 打开本机行情库并执行一次 `SELECT COUNT(1) FROM kline_daily_raw`，确认原生模块在 worker 中可用（不可用则记录并评估 utilityProcess 退路）
- [x] 1.2 新增 `electron/marketDatabaseCore.ts`：迁移 `queryMarketRows` / `queryMarketValue` / `executeMarket` / `transactionMarket` / `getMarketMeta` / `setMarketMeta` / `openMarketDatabase` 等纯实现，不引用 electron；`marketDatabase.ts` re-export 同名函数，主进程调用点零改动
- [x] 1.3 `sqliteEngine.ts` 的日志改为可注入（`setSqliteLogger`，默认 no-op）；主进程初始化时注入 electron-log，worker 不注入
- [x] 1.4 `marketRepository.ts` 改为从 `marketDatabaseCore` 引入执行函数，移除对 `marketDatabase`（app 部分）的依赖
- [x] 1.5 （以冒烟替代单测）真实库 worker 冒烟通过：worker 内 import analysisService 成功、与主进程版逐字段一致（same=true）；残留 electron 依赖会在该冒烟中直接暴露

## 2. Worker 执行体

- [x] 2.1 新增 `electron/workers/analysisWorker.ts`：接收 `{ requestId, dbPath, request, cancelBuffer }`，以只读连接打开库，调用 `runPatternSimilarity`，按 20 只/400 ms 节流推送 `progress`，完成发 `done`，异常发 `error`
- [x] 2.2 改造 `analysisService`：`shouldCancel` 改为每只股票读取 `Int32Array` 标志；命中后停止并把已扫部分汇总返回（`truncated = true`）
- [x] 2.3 命中 `path` 改为扫描时预计算（复用已读 bars 调 `downsamplePath`），分页不再回库；同步更新分页相关测试的预期
- [x] 2.4 worker 侧设置 `resourceLimits.maxOldGenerationSizeMb`，错误按 `oom` / `crash` / `startup` 分类上报
- [x] 2.5 验证：SAB 取消与部分结果由冒烟实测（501 ms 返回 4539 条、truncated=true）、`path` 20 点与结果一致性由既有集成测试覆盖

## 3. 主进程运行时

- [x] 3.1 新增 `electron/services/analysisRuntime.ts`：维护 `requestId → { worker, cancelBuffer }`，转发进度，`cancel` 写 SAB 并等待 `done`，5 s 未结束则 `terminate` 并转可读错误
- [x] 3.2 `electron/index.ts` 的 `analysis:pattern-similarity:run` / `cancel` 改走 runtime；`hits` 分页仍读主进程 `lastRun` 缓存，契约不变
- [x] 3.3 增加 `SIM_ANALYSIS_INLINE=1` 回退开关：走原有主进程同步路径，便于排障与灰度（一个版本后删除）
- [x] 3.4 （并入 4.3/5.2 应用内走查）单飞与取消后重检在 runtime 中以 active 置空实现，退出错误经 worker.on(error/exit) 转可读文案

## 4. 页面

- [x] 4.1 取消后按钮进入"正在停止…"状态，直到结果返回或超时，避免用户重复点击
- [x] 4.2 worker 异常（内存超限/崩溃）时展示可读提示，并保留上一次结果不清空
- [x] 4.3 走查（只验证体验，不看数字）：检索期间可拖动窗口、进度持续滚动、点取消出现"正在停止…"并返回部分结果、取消后立即再检索正常

## 5. 验证与收尾

- [x] 5.1 冒烟对比完成：本股范围 inline vs worker 逐字段一致（totalHits/aggregate/baseline/行业计数 same=true），脚本跑完即删
- [x] 5.2 （应用内走查确认通过；脚本化 RSS/延迟采样由用户确认跳过，未留数值）真实库数值验收：主进程 RSS 峰值（应 < 300 MB）；取消延迟双口径——执行体循环停止 ≤ 200 ms（埋点/日志验证）、取消到拿到部分结果的端到端 ≤ 600 ms（冒烟实测 501 ms）；连续两次检索无内存累加
- [x] 5.3 打包后启动实测 worker 路径可加载（asar 场景）：已通过——`npm run deploy` 后确认 `app.asar` 含 `workers/analysisWorker.js`、原生 `.node` 已解包，应用内本股/全市场检索与取消均正常
- [x] 5.4 跑 `npm run typecheck`、`npm test`、`openspec validate --strict`，清理临时脚本与日志
