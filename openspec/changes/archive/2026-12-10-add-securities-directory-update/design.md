## Context

「股票列表」页只读本地 `securities` 表，现有「刷新」按钮仅重新查询。更新名录要走「行情库」页的 `refreshUniverse()`：创建 `sync_state` 任务、改写控制状态、补建日线任务并启动调度器；行业补齐另有 `market:industry:sync`，依赖 `security_industry_sync_state` 做断点与重试统计，并提供状态查询与取消接口。用户明确不需要这套任务状态管理：更新完股票列表后直接下载更新行业数据即可，结果写回 `securities`。

可复用实现：
- `syncSecuritiesUniverse(db, deps, 'all')`：一次抓在市与退市两侧并合并写入 `securities`。
- `fetchSecurityIndustry()` / `fetchWithRetry()` + `createJitteredRateLimiter()`：单只行业抓取、重试与 1~2 秒随机间隔。
- `INDUSTRY_SOURCE = 'eastmoney-f10'`：行业来源固定。

## Goals / Non-Goals

**Goals:**
- 股票列表页一个按钮完成「抓取名录 → 下载缺失行业 → 刷新表格」。
- 全程不创建任务、不写任何同步状态表、不启动调度器、不拉 K 线或交易日历。
- 名录与行业都只写 `securities` 表。
- 失败可读、重复点击不并发。

**Non-Goals:**
- 不改变 `refreshUniverse()` 和 `market:industry:sync` 这两个既有通道的行为。
- 不删除或迁移 `security_industry_sync_state` 表（既有通道仍在使用），新路径不读写它。
- 不实现断点续传、状态查询、取消、覆盖率统计、全量行业重刷。
- 不展示逐标的进度条。

## Decisions

### D1：一个 IPC 通道串行完成名录与行业，前端只等一次
新增 `market:securities:refresh`（无入参）。若先抓名录、再调用既有 `market:industry:sync`，前端就得轮询状态、处理竞态，正是用户不要的复杂度。改为处理器内串行 await 两步，返回后前端刷新一次表格即可。

**备选方案**：拆成两个通道由前端编排。弃用：会引入状态轮询与失败竞态处理。

### D2：名录复用 `syncSecuritiesUniverse(db, deps, 'all')`
在 `MarketSyncService` 上新增 `refreshSecuritiesDirect()`，复用服务已有的 `db` / `limitedFetch` / `limitedSdk()` / `now`，直接调用 `syncSecuritiesUniverse(..., 'all')`。不调用 `insertPendingTasks` / `setTasksPending` / `setControl` / `ensureDailyTasksForAllSecurities` / `startScheduler`；单来源失败沿用原有容错，全部失败才返回错误。

### D3：行业补齐写成无状态直连函数，不复用 `syncIndustries()`
在 `industryService.ts` 新增 `refreshIndustriesDirect(db, deps)`：
- 查询 `SELECT code, exchange FROM securities WHERE type = 'STOCK' AND industry IS NULL ORDER BY code`。
- 复用既有 `fetchWithRetry()` 与 1~2 秒随机间隔限速；成功即用事务批量 `UPDATE securities SET industry, industry_source, industry_synced_at, updated_at WHERE code = ?`。
- 失败或接口确认无行业只写日志并继续，不写任何状态表；由于行业列仍为 `NULL`，下一次调用自然会再次纳入。
- 用进程内布尔标志防止与直连名录更新并发，不做持久化状态。

**备选方案**：给 `syncIndustries()` 增加跳过状态表的开关。弃用：会把大量状态分支塞进既有函数，且改变既有通道行为。

### D4：新通道不读写 `security_industry_sync_state`
表仍存在于数据库中供既有 `market:industry:sync` 使用，但本次新增路径的待处理集合完全由 `securities.industry IS NULL` 决定，成功/失败都不写该表。因此没有 `resetInterruptedIndustryStates`、断点、重试队列、`failed` / `skipped` 状态或覆盖率统计。

### D5：返回结构包含两阶段结果
新增 `SecuritiesRefreshResult = { success, total?, active?, industryUpdated?, error? }`。行业补全过程不因个别标的失败而失败；只有名录抓取全部来源失败或发生异常才返回 `success: false`。

## Risks / Trade-offs

- [单次 IPC 需等待所有缺失行业下载完，可能持续数分钟] → 用户已接受「直接下载更新」的语义；按钮显示更新中，无进度事件。若后续需要进度，再另加事件通道，不在本次范围。
- [失败标的每次都会被重新请求] → 这正是「无状态」的取舍：不维护失败队列，靠 `industry IS NULL` 自然筛选；单只最多 3 次退避重试，失败只记日志。
- [未设连续失败熔断] → 简化实现；若接口整体限流，单次调用会持续较慢，用户可取消关闭窗口（进程内请求随窗口中止）。
- [新路径不写状态表，行情库页的行业统计不会反映这次更新] → 已确认可接受；既有通道行为不变。

## Migration Plan

无数据库结构变更、无数据迁移。回滚只需回退代码；既有 `refreshUniverse()` 与 `market:industry:sync` 保持不变。

## Open Questions

无。行业范围已确认为 `missing`（只补缺失），不读写 `security_industry_sync_state`。
