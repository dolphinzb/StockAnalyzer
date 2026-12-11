## Context

「行情更新」tab 的全市场更新（`updateKlineRange`，`scope = 'market'`）当前分两段执行：

1. `prefetchRangeBars` 按 `buildSohuBatchPlans` 生成的批计划（按锚点分桶、`SOHU_BATCH_SIZE = 50`）逐批请求搜狐批量接口，把每批转换后的日线写入进程内 `Map<string, DailyBarRow[]> runDailyBarCache`；
2. 全部批次完成后，才 `for (const target of targets)` 逐只调用 `updateSingleRange`，从缓存取数并写库、重建因子、重建周/月线、质量检查。

缓存持有的是对象数组：每根 bar 11 个字段（`toDailyBars` 转换），`tradeDate` 由 `slice(0, 10)` 新建字符串。按 5000 只 × 2400 个交易日估算约 1200 万根 bar、接近 2 GB，且 `fetchBars` 命中后只 `filter` 不 `delete`，整个请求期间没有任何释放点。用户在长区间场景下点「开始更新」会直接 OOM 崩溃。

约束：

- 更新跑在 Electron 主进程；写库是 better-sqlite3 同步调用；请求经行情库限速器（默认 3 req/s）。
- 批量接口只能按批取得数据，单批最多 50 只，无法逐只流式返回。
- 逐只处理阶段没有任何跨证券依赖：因子按该证券库内全历史重算、周/月线按该证券受影响区间重建、质量检查只看该证券——因此批与批之间可独立处理。
- 更新通道不提供取消；批计划在请求发起时一次生成。

## Goals / Non-Goals

**Goals:**

- 让全市场更新的内存峰值与目标证券总数解耦，只与「当前一批证券数 × 区间交易日数」相关。
- 保持对外可观察行为不变：写入集合、`barsWritten`、`successCount` / `failedCount`、`firstDate` / `latestDate`、失败隔离语义、进度事件契约、页面展示。
- 改动范围收敛在 `marketDataSyncService.ts` 的区间更新分支，不动增量同步与单只更新路径。

**Non-Goals:**

- 缩短全市场更新的总耗时（顺序批处理的总时间是「下载总和 + 处理总和」，与现状相同）。
- 下载与处理重叠的并发流水线（会引入批次间并发与主进程阻塞风险，本次不需要）。
- 按区间长度自适应批大小。
- 新增内存监控、`--max-old-space-size` 等进程参数调整。
- 前端与 IPC 契约改动。

## Decisions

### D1：把「全量预取」改为「按批预取 → 即时处理 → 释放」

批循环结构改为：

```
runDailyBarCache.clear()
for (plan of plans) {                    // 批计划顺序执行
  fetchRangeBatch(plan)                  // 只把这一批写入 runDailyBarCache
  for (code of plan.stockCodes) {        // 立即处理这一批
    updateSingleRange(...)
    runDailyBarCache.delete(symbol)      // 处理完立刻断开引用
  }
}
```

`prefetchRangeBars` 拆成两个内部函数：`buildRangePrefetchPlans`（只产出计划，含 `securityByCode` 映射）与 `fetchRangeBatch`（拉取一批、写缓存、失败重试与「失败批删缓存」逻辑照搬现有实现）。

理由：一次性消除内存占用与证券总数的乘积项，且不需要新依赖、新数据结构或事务改造。

替代方案与否决理由：

- **紧凑表示缓存**（列式 `Float64Array` + 日期字符串池，把每根 bar 从约 150 B 压到约 50 B）：能降 3 倍，但峰值仍与证券数相乘，5000 只 × 长区间依然会爆，属于把阈值往后挪，不解决根因。
- **缓存落盘**（临时表或临时文件）：内存确实降下来，但引入临时存储生命周期、清理失败与 IO 放大，复杂度远高于按批释放，收益同 D1。
- **只保留「有数据/无数据 + 覆盖区间」元信息、处理时重新单股请求**：会把批量请求退化成 5000 次单股请求，直接违反现有 spec。

### D2：缓存以批为单位释放，不依赖 GC 主动回收

`runDailyBarCache.delete(symbol)` 是必须动作：仅把批变量置空不会让 `Map` 放开引用，峰值不会下降。释放时机为「该只处理结束（无论成功或失败）」，位置在 `updateSingleRange` 返回或抛出后的 `finally` 语义处，避免失败分支漏删。

该 Map 同时被增量预取使用，因此只在区间更新分支改动引用生命周期，`prefetchIncrementalBars` 与调度器的使用方式保持不变。

### D3：批划分与请求节奏完全沿用现有实现

计划仍由 `buildSohuBatchPlans`（锚点分桶、50 只/批）生成；批与批之间串行，单批仍走 `limited()` 限速器与 `SOHU_BATCH_MAX_RETRIES` 退避重试。理由：省内存不需要动网络层，改动面越小越好。并发拉批会同时抬高内存峰值（多批同时驻留），与本次目标冲突。

### D4：进度契约不变

`total` 仍为 `targets.length`，`processed` 仍在批内逐只累加后推送，`steps` 仍按「换股即重置」的快照方式推送，前端 `MarketKlineUpdatePanel.vue` 不改。副作用是预取阶段仍显示 `已处理 0/0`（与现状一致），不新增批次字段。

### D5：失败语义仍在批内收敛

`fetchRangeBatch` 重试耗尽后删除该批缓存，该批证券在处理时按单股请求 + 空白间隔续拉补齐；批内某只处理抛错只累加 `failedCount` 并继续批内下一只，不中断后续批次。与现有「全市场单只失败不中断」一致。

### D6：处理顺序随批计划变化

现状按 `listSecurities` 返回顺序逐只处理；改后按批计划顺序（先 `requestStartDate` 桶、再 code）处理。`failures` 列表与「当前证券」的出现顺序因此变化，结果统计语义不变，测试按新顺序固化。

## Risks / Trade-offs

- [漏删缓存条目 → 峰值退化为原问题] → 单测断言处理过程中 `runDailyBarCache.size` 不超过当前批证券数；把删除放在单只处理的 `finally` 路径上。
- [批内处理连续同步执行，主进程阻塞更集中] → 实际比现状更均匀：现状是全部预取完成后连续处理 5000 只、中间几乎没有真实网络等待；改后每批之间插入一次真实请求等待，宏任务有机会执行。
- [进度从「一次性跳到底」变为「每 50 只跳一档」] → 与现状相比更早开始动；不引入插值，符合「一行文案」的展示约束。
- [单批峰值仍随区间长度增长] → 极端区间（约 20 年、5000 个交易日）单批 50 只约 25 万根 bar、几十 MB，相对目标规模可接受；若将来仍不够，再单独讨论批大小自适应。
- [批顺序改变让既有断言按旧顺序写死的测试失败] → 实现时同步更新 `tests/unit/marketKlineUpdate.test.ts` 中依赖顺序的用例。

## Migration Plan

- 无数据库结构、无数据迁移、无 IPC 契约变更。
- 上线即生效，回滚方式为还原 `updateKlineRange` 批循环与 `prefetchRangeBars` 的单次全量实现，缓存语义随之恢复。

## Open Questions

- 无。批大小维持 50，是否自适应留待后续按实测峰值再议。
