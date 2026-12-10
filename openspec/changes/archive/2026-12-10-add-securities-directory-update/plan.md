# 计划：股票列表页直连更新证券名录与行业

## 1. 背景与目标
- 关联 proposal：`add-securities-directory-update/proposal.md`
- 业务问题：股票列表页只能重查本地库；更新名录与行业要走带任务调度和状态表的复杂流程。
- 用户场景：点击「更新股票列表」，一次抓名录、直接下载缺失行业，结果写回 `securities`。
- 成功标准：单次 IPC 完成两步写库；不创建任务、不读写 `security_industry_sync_state`、不启动调度、不拉 K 线；页面只刷新一次。
- 不在范围内：断点续传、状态查询、取消、覆盖率统计、全量行业重刷、进度事件。

## 2. 现状与约束
- 当前：`market:securities:list` 只读本地；`market:sync:refresh-universe` 带任务与日线调度；`market:industry:sync` 依赖 `security_industry_sync_state` 并提供状态/取消接口。
- 现有模块/数据表：`marketUniverseService.syncSecuritiesUniverse`、`industryService.fetchWithRetry`、`marketRepository`、`securities`、`meta`、`sync_state`、`security_industry_sync_state`。
- 约束：Electron IPC 需经 `SCHEMAS` 校验；无新增依赖；沿用东财 F10 单源与 1~2 秒随机间隔。
- 依赖系统：交易所官网、stock-sdk、东财 F10。

## 3. 总体架构
- 架构风格：主进程直连抓取，IPC 一次调用完成名录与行业，渲染进程只等待与刷新。
- 模块划分：名录直连服务、行业直连服务、IPC/类型契约层、页面按钮。
- 边界：不调用 `refreshUniverse()` / `syncIndustries()`；既有通道与状态表保持不变但新路径不使用。
- 关键数据流：远程来源 → `securities`（名录）→ `securities`（行业列）→ `market:securities:list` → 表格。
- 关键调用链：按钮 → `market:securities:refresh` → `refreshSecuritiesDirect()` → `refreshIndustriesDirect()` → `loadPage()`。

## 4. 模块设计
### 4.1 名录直连服务（marketDataSyncService）
- 职责：复用已有 `db` / `limitedFetch` / `limitedSdk()` 调用 `syncSecuritiesUniverse(..., 'all')`。
- 输入/输出：无入参 → `{ total, active }`。
- 异常处理：部分来源失败记日志继续；全部失败抛错转 `success: false`。

### 4.2 行业直连服务（industryService）
- 职责：查询 `securities` 中 `type='STOCK' AND industry IS NULL` 的标的，逐只下载并写回行业列。
- 输入/输出：`db` + `fetchText` → 更新条数。
- 复用：`fetchWithRetry()`、`createJitteredRateLimiter()`、`INDUSTRY_SOURCE`。
- 异常处理：失败/无行业只记日志；不写任何状态表；返回成功写入数。

### 4.3 IPC 与契约层
- 注册 `market:securities:refresh`，串行调用 4.1、4.2，合并结果；捕获异常转可读错误。

### 4.4 股票列表页
- 删除「刷新」，新增「更新股票列表」；点击后禁用按钮，等待一次 IPC，成功后 `loadPage()`，失败 toast。

## 5. 数据设计
- 不新增或修改表结构；不写 `sync_state` 与 `security_industry_sync_state`。
- 写入列：`securities` 的名称/交易所/类型/上市/退市/在市状态/`fetched_at`/`securities_synced_at`，以及 `industry` / `industry_source` / `industry_synced_at` / `updated_at`。

## 6. 接口设计
### 6.1 内部接口
- `market:securities:refresh()` → `SecuritiesRefreshResult { success, total?, active?, industryUpdated?, error? }`，无入参，schema 为空数组。
- 错误：名录全部来源失败、并发重复调用返回 `success: false`。

### 6.2 外部接口
- 远端：交易所名录、stock-sdk、东财 F10 上市日期与行业接口；沿用现有限速与 HTTP 实现。

## 7. 关键流程
1. 点击按钮 → 禁用 → 调用 `market:securities:refresh`。
2. 主进程抓名录并写 `securities` → 读取行业为空个股。
3. 逐只下载行业，批量写回 `securities`；失败只记日志。
4. 返回结果 → 前端 `loadPage()` → 恢复按钮；失败则 toast。

## 8. 非功能设计
- 性能：单次合并写入；行业单并发 + 1~2 秒随机间隔；无进度事件。
- 可靠性：进程内并发表标志；单来源容错；失败标的下次自然重试。
- 可观测性：`electron-log` 日志与 toast。
- 兼容性：既有 IPC 与页面行为不变。

## 9. 风险与取舍
- 单次调用可能持续数分钟且无进度 → 按钮 loading 提示，用户已接受。
- 失败标的每次重试 → 无状态设计的取舍，最多 3 次退避后记日志。
- 行情库页行业统计不反映本次更新 → 既有通道不变，已确认可接受。
- 回滚：回退代码，无数据迁移。

## 10. 与 OpenSpec 工件的对应关系
- proposal 的两项改动落到第 4、6、7 节。
- `securities-universe-direct-refresh` 场景由 4.1、4.3、7 实现；`security-industry-data` 新增要求由 4.2 实现；`securities-directory-ui` 场景由 4.4、7 实现。
- design 的 D1~D5 分别对应 3、4、6、9 节。
- tasks 各组任务对应上述模块与接口。
