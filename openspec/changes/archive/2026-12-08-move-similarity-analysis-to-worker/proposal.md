## Why

形态相似性检索（`add-pattern-similarity-analysis` 已归档）的全市场扫描实测 **339 s / 5249~5563 只 / 1730 万窗口**，且整条链路是同步的：`readAdjustedDaily`（better-sqlite3 同步语句）+ 纯 CPU 打分，全链路零 `await`。这导致主进程事件循环被连续占用数分钟，表现为窗口拖不动、进度停在 0%、取消按钮完全失效——不是渲染层问题，而是执行位置错误。

## What Changes

- **BREAKING（内部契约，不对外发布）**：把扫描与统计从主进程搬到 `worker_threads`，主进程只负责窗口、IPC 与进度转发；渲染进程 API（`analysisAPI`）签名保持不变
- 解耦 `analysisService` 对 `electron` 的隐式依赖（`app.getPath`、`electron-log`），使"给一个只读 dbPath 就能跑"：
  - 抽出不依赖 electron 的 `marketDatabaseCore`（SQL 执行/查询/事务/元数据）
  - `sqliteEngine` 的日志改为可注入，worker 内使用 no-op
- 新增 worker 入口与主进程运行时：请求映射、进度转发、`SharedArrayBuffer` 取消标志、5 s 兜底 `terminate`、异常退出转可读错误
- 取消语义修正：扫描循环逐股读取共享标志位，取消后**200 ms 内**停止并返回已完成部分（`truncated = true`）
- 命中后续路径（`path`）改为**扫描时预计算**，消除分页读取时主进程回库读全历史（每页 50 只，最坏 1~3 s）造成的二次卡顿
- 执行体内存上限（`resourceLimits.maxOldGenerationSizeMb`），超限只崩 worker，不拖垮应用

## Capabilities

### New Capabilities

- `analysis-worker-execution`: 定义长任务分析的执行模型——检索必须在主进程之外的执行体运行、主进程在检索期间保持响应、取消通过共享内存标志位即时生效并返回部分结果、执行体崩溃/超时不得导致应用不可用、同一请求在迁移前后的统计结果必须一致、执行体内存上限与生命周期约束。

### Modified Capabilities

（无。`pattern-similarity-search` / `pattern-forward-return-stats` / `pattern-similarity-view` 的功能性 REQUIREMENTS 不变：检索范围、相似度口径、统计口径、页面字段与分页行为均保持原样，本次只改变"在哪里执行"。）

## Impact

- **新增**：`electron/workers/analysisWorker.ts`、`electron/services/analysisRuntime.ts`、`electron/marketDatabaseCore.ts`
- **修改**：`electron/services/analysisService.ts`（可注入取消源、逐股检查标志位、路径预计算、去掉主进程专属假设）、`electron/services/marketRepository.ts`（改为从 core 引入）、`electron/marketDatabase.ts`（re-export core，保留 app 路径与迁移）、`electron/sqliteEngine.ts`（可注入 logger）、`electron/index.ts`（IPC 改走 runtime，`hits` 分页仍由主进程处理缓存命中）、`src/stores/patternSimilarity.ts` 与页面（"正在停止…"文案、worker 异常提示）
- **不修改**：`shared/analysis/*` 算法、`shared/types` 契约（除可选的进度阶段说明）、数据库结构、迁移
- **依赖**：无新增第三方依赖；`better-sqlite3` 复用（worker 内新建只读连接，WAL 下与主进程读写连接共存）
- **打包**：`tsc -p tsconfig.node.json` 已包含 `electron/**/*.ts`，worker 产物自动落在 `dist-electron/electron/workers/`，无需改构建配置
- **风险**：`better-sqlite3` 在 `worker_threads` 中的加载需实测；失败时退路是 `utilityProcess`（解耦完成后仅需替换启动方式，算法不动）
