## Context

`add-pattern-similarity-analysis` 已归档，功能口径稳定：全市场、窗口 20、门槛 0.9、不截断时实测 **12 519 条命中、5563 只标的、1730 万窗口、339 s、RSS 峰值 404 MB**。问题不在算法，在执行位置。

**现状（已核实）**：

- `analysisService.runPatternSimilarity` 是同步函数：逐股 `readAdjustedDaily`（better-sqlite3 同步语句）→ 滑窗打分 → 基线累计 → 全量排序/聚合，**全链路零 `await`**
- 单只股票约 60 ms，5563 只连成数分钟连续占用主进程事件循环
- IPC `analysis:pattern-similarity:run` 在 handler 内同步调用它；`cancel` 也是 IPC，主进程忙于循环时根本轮不到处理；扫描循环只读主进程内存标志 → **取消失效**
- 进度事件虽在循环内 `webContents.send`，但主进程不空转，渲染进程要等循环结束才能收全

**依赖链（决定改造范围）**：

```
analysisService → marketRepository → marketDatabase → import { app } from 'electron'
                                                   → import log from 'electron-log'
sqliteEngine → import log from 'electron-log'
```

`worker_threads` 不是 Electron 主线程，拿不到 `app`，因此必须先解耦，否则 worker 里 import 即失败。

**构建现状**：`build:electron` 是 `tsc -p tsconfig.node.json`（CommonJS，`outDir: dist-electron`，`include: electron/**/*.ts`），worker 文件会自动编译到 `dist-electron/electron/workers/`，**不需要新增构建配置**。

## Goals / Non-Goals

**Goals:**

- 检索期间主进程与窗口保持响应（拖动、菜单、进度、取消）
- 取消从"失效"变为 **200 ms 内生效**并返回部分结果
- 执行体崩溃/超限不影响应用可用性
- 迁移前后同参数结果逐字段一致
- 消除分页读取时主进程回库读全历史造成的二次卡顿

**Non-Goals:**

- 不改相似度算法、统计口径、页面字段与分页行为
- 不做序列预热/覆盖索引等提速（耗时仍为分钟级，另议）
- 不引入多检索并行（仍为单飞）
- 不改数据库结构、不加迁移

## Decisions

### D1 执行体：`worker_threads` 而非 `utilityProcess`

| | worker_threads | utilityProcess | 主进程 `await setImmediate` |
|---|---|---|---|
| UI 卡顿 | 不卡 | 不卡 | 每 60 ms 一顿，CPU 100% |
| 取消 | SAB 标志位，毫秒级，**可返回部分结果** | `kill()` 立即，但丢结果；要部分结果得再补协作式取消 | 可行但受主进程调度影响 |
| 内存归属 | worker 堆，可设上限 | 独立进程，完全隔离 | 仍在主进程 |
| 崩溃隔离 | 中（同进程） | 强 | 无 |

选 worker_threads：规格要求"取消后返回已完成部分"，SAB 是最直接的实现；`resourceLimits` 足以把 OOM 限制在 worker 内。若实测 `better-sqlite3` 在 worker 中不可用，退路是 utilityProcess——解耦完成后算法层不动，只换启动方式。

### D2 解耦：抽 core + 注入 logger，而非复制代码

- 新增 `electron/marketDatabaseCore.ts`：迁移 `queryMarketRows` / `queryMarketValue` / `executeMarket` / `transactionMarket` / `getMarketMeta` / `setMarketMeta` / `openMarketDatabase` 等纯实现，不引用 electron
- `marketDatabase.ts` 保留 `app.getPath` 路径解析与迁移入口，并 re-export core 的同名函数 → 主进程既有调用点零改动
- `sqliteEngine.ts` 的 `log` 改为注入：`setSqliteLogger(logger)`，默认 no-op；主进程初始化时注入 electron-log，worker 不注入
- `marketRepository.ts` 从 core 引入执行函数，不再依赖 `marketDatabase` 的 app 部分

验证方式：写一个纯 Node 单测，直接 `import` `analysisService` 并在临时库上跑一次单股检索；若还有 electron 依赖，会在该用例里立刻暴露。

### D3 协议：run / progress / done / error 四类消息

```
主→worker: { type:'run', requestId, dbPath, request, cancelBuffer }
worker→主: { type:'progress', phase:'scan'|'aggregate', processed, total, percent }
           { type:'done', requestId, result }   // 统计 + 全量命中（含 path）
           { type:'error', requestId, kind:'oom'|'crash'|'startup', message }
```

- **不在 worker 内做分页**：命中集合随 `done` 一次性回传（1.2 万条、含 20 点 path，预计 8~15 MB，structured clone 数十毫秒），主进程保留现有 `lastRun` 缓存与 `hits` 分页通道，渲染进程契约完全不变
- 若后续命中量级升到十万级，再改为"worker 持有命中 + 分页消息"，当前不做

### D4 取消：SAB 标志位 + 5 s 兜底终止

- 主进程 `new SharedArrayBuffer(4)`，`cancel` 时 `Atomics.store(flag, 0, 1)`，**不经过 worker 消息队列**
- worker 内扫描循环每只股票开头读一次标志；命中后 `break`，继续汇总已扫部分并 `done`
- 延迟上限 = 写入标志 + 当前这只股票的剩余同步工作（约 60~100 ms），满足 200 ms 要求
- 主进程写入后等待 `done`；5 s 未结束则 `terminate()`，把请求 reject 为可读错误（或返回上一次已完成结果，若存在）

### D5 path 改为扫描时预计算

现状：`path` 在分页读取时回主进程读库生成，每页 50 只 × 读全历史，最坏 1~3 s，仍然卡主进程。

改为：扫描时命中已在内存中持有该股 bars，顺手 `downsamplePath`（20 个数字），单条约 160 B → 1.2 万条约 2 MB。收益：

- 分页变成纯内存切片，主进程零 IO、零阻塞
- worker 只回传一次，简化生命周期

### D6 生命周期：单飞 + 每次新建

- 全局只允许一个检索；新请求先 `terminate` 旧 worker
- `done`/`error`/`terminate` 后清理映射，不常驻（释放 840 MB 级堆）
- 代价：每次多 ~50 ms 启动，可忽略

### D7 只读连接与 WAL 共存

- worker `new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true })`
- 主进程可能在同步写库：WAL 允许读写并发，worker 读到的是已提交快照；若目标句柄处于 checkpoint，SQLite 会自动处理
- worker 禁止任何写操作（不跑迁移、不建表）

### D8 一致性验证：同一库双跑对比

保留现有 `runPatternSimilarity(db, request)` 纯函数导出供测试与对比使用；新增临时脚本对同一参数分别走"直接调用"与"经 worker"，逐字段比较 `totalHits`、各周期统计、基线、行业对照、分层桶，作为验收依据（脚本跑完即删，不进仓库）。

## Risks / Trade-offs

- **[`better-sqlite3` 在 worker 中加载失败]** → 先做 10 行探针验证；失败则改用 `utilityProcess`（解耦已完成，算法层不动），预算增加约 0.5 天
- **[仍有隐藏 electron 依赖]**（`marketPeriod` / `marketSyncPolicy` 等间接引入） → 用纯 Node 单测跑通 `analysisService` 的 import 与单股检索作为门禁
- **[命中回传体积过大]** → 实测 1.2 万条含 path 约 8~15 MB、clone 数十毫秒；若超 30 MB 再改分块或 worker 持分页
- **[worker 堆上限设太紧导致大样本 OOM]** → 初值 1536 MB；页面错误提示引导"提高门槛/缩小范围"，并在设计里保留调参位
- **[asar 下 worker 路径不可用]** → worker 文件在 `dist-electron/electron/workers/`，`files` 已含 `dist-electron/**/*`；打包后实测一次启动，必要时把 worker 加入 `asarUnpack`
- **[取消仍要等当前股票读完]** → 单只 60~100 ms，在 200 ms 预算内；若将来单只变慢，可在窗口循环内加二次检查
- **[测试基建]** → 现有单测直接调纯函数不受影响；worker 集成测试在 Node 环境用 `new Worker` 跑临时库，不进 Electron

## Migration Plan

1. 解耦（core + logger）→ 纯 Node 单测通过，主进程行为不变
2. 新增 worker 入口与 runtime，IPC `run`/`cancel` 切到 runtime；`hits` 仍走主进程缓存
3. 页面补"正在停止…"与 worker 异常提示
4. 双跑一致性对比 + 真实库走查（拖动、进度、取消、错误恢复）
5. 保留 `SIM_ANALYSIS_INLINE=1` 环境变量可回退到主进程执行一个版本，确认稳定后删除

回滚：单个 commit revert 即可——解耦是等价重构，不改变主进程路径的行为。

## Open Questions

（已全部定案，见下）

1. ~~worker 堆上限~~ → **1536 MB**（`maxOldGenerationSizeMb`）；压力实测若不足再上调，超限按 `oom` 分类返回可读错误
2. ~~`scope='stock'` 是否统一走 worker~~ → **统一走**：本股检索也经 worker，避免两套路径与两套错误处理；~50 ms 启动开销可接受
3. ~~5 s 兜底终止时返回什么~~ → **有缓存则返回上一次已完成结果并标注"可能不是本次请求"，无缓存则返回可读错误**；两种情况都 MUST NOT 让渲染进程无限等待（实现时注意该"复用缓存"路径要把 `truncated` 置 true 并附告警）
