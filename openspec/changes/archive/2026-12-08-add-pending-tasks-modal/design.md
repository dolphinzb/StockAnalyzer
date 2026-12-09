## Context

行情库页面（`src/views/MarketDataView.vue`）通过 `useMarketDataSync` 每 1 秒（运行中）或 5 秒轮询 `market:sync:status`，拿到 `MarketSyncStatus` 后展示“真实待补任务数”（`incrementalTaskCount`）。这个数字由 `electron/services/marketDataSyncService.ts` 的 `getIncrementalSummary()` 汇总，内部调用 `summarizeIncrementalTasks()` 得到：

- `realGapTaskKeys`：真实缺口任务键（`代码:raw_daily`）；
- `gapStartByTaskKey`：真实缺口任务的缺失首日（含停牌日）；
- `anchorByTaskKey`：真实缺口任务的 `last_success_date`；
- `suspensionCoveredTaskKeys`：被停牌区间覆盖、不计入真实缺口的任务。

汇总结果由 `summaryCache` 缓存，并以 `sync_state` 修订号、停牌事件修订号和停复牌数据状态作为失效键。渲染进程现有 API 只有状态聚合值，没有明细查询入口，因此页面只能显示一个数字。

约束：页面只负责触发与观测同步；本变更不得改变任务生成、断点推进、停牌排除与增量补跑算法，也不得让明细查询触发任何网络请求或同步调度。

## Goals / Non-Goals

**Goals:**

- 提供只读的待补任务明细查询通道，口径与 `incrementalTaskCount` 完全一致。
- 行情库页面点击“真实待补任务数”打开弹窗，展示代码、名称、类型、最后成功日期与缺失起始日。
- 弹窗按需加载，不进入状态轮询，不触发同步；大数据量下不一次性渲染全部行。

**Non-Goals:**

- 不做明细的筛选、搜索、导出、单条重试或点击跳转。
- 不改变停牌覆盖分类、增量补跑、全量回填与任务状态机。
- 不新增数据库表、迁移或运行时依赖。
- 不在明细中返回失败原因、重试次数等失败任务字段（已有“失败任务”表）。

## Decisions

### D1：复用增量汇总缓存生成明细，不新增分类查询

明细直接由 `getIncrementalSummary(latest)` 的 `realGapTaskKeys`、`gapStartByTaskKey`、`anchorByTaskKey` 派生，不重新查询 `sync_state` 做分类。

理由：保证明细条数与 `incrementalTaskCount` 在任意时刻同源、同缓存失效条件，避免两套口径漂移；也避免明细查询重复做一次全表分类。备选方案是新增 SQL 联表查询，但会复制停牌区间判定逻辑，风险高。

### D2：证券名称与类型批量读取

明细需要的名称与类型来自 `securities` 表。实现时一次性 `listSecurities(db, { activeOnly: true })` 建 `Map<code, security>`，再按任务键填充，避免数千次 `getSecurity()` 点查。

理由：真实缺口任务数量可达数千，逐条点查会明显拖慢打开弹窗的响应。

### D3：新增无入参 IPC 通道 `market:sync:pending-tasks`

通道走现有 `handleValidated` + `SCHEMAS`，schema 为空数组，与 `market:sync:status` 等无入参通道一致；preload 暴露 `marketDataAPI.getPendingTasks()`。异常时主进程记录日志并返回空数组，保持页面可渲染而不是收到未处理异常。

备选方案是在 `market:sync:status` 中直接内嵌明细，但会让 1 秒/5 秒轮询载荷随任务数增长，故不采用。

### D4：弹窗按需加载，不加入轮询

明细只在用户点击数字打开弹窗时查询，并提供“刷新列表”按钮；不参与 `useMarketDataSync` 的轮询调度。弹窗头展示本次查询对应的最新交易日与待补任务数，作为快照说明。

理由：明细是人工核对用的低频只读数据，放进轮询会持续传输数千条记录。

### D5：弹窗内客户端分页与排序

明细在弹窗内每页展示 100 条，仅渲染当前页；排序以证券类型为主键：`STOCK`（股票）在前、`FUND`（基金）在后，组内按 `lastSuccessDate` 升序（断点最旧优先），相同日期按证券代码升序。排序在 `getPendingTasks()` 中完成，页面直接按返回顺序渲染，保证弹窗与查询结果一致。

理由：避免数千行 DOM 同时渲染；用户明确要求股票在上、基金在下，组内断点最旧的标的通常最需要关注。备选方案是后端分页，但明细本身来自内存汇总，后端分页只会增加通道参数与状态复杂度。

### D6：数字为零时不提供入口

`incrementalTaskCount` 为 0 时渲染普通文本，不渲染可点击按钮；大于 0 时按钮可见并有明确标题提示。

## Risks / Trade-offs

- [明细与状态数字短暂不一致] → 明细是打开/刷新时的快照；弹窗头展示快照对应的待补任务数与最新交易日，并提供刷新按钮。
- [数千条明细的 IPC 载荷较大] → 只在点击时传输，单次载荷约数百 KB；页面分页渲染，不进入轮询。
- [证券名称或类型缺失] → 名称/类型显示 `—`，不阻断列表；待补任务本身仍可核对代码与日期。
- [查询异常导致空列表被误解为“无待补”] → 通道异常返回空数组但页面保留错误状态并展示重试入口；正常空列表与查询失败在 UI 上区分。

## Migration Plan

无数据库迁移。上线后新增通道与页面入口即可生效；如需回滚，移除通道、preload 暴露与页面入口，状态聚合与同步行为不受影响。
