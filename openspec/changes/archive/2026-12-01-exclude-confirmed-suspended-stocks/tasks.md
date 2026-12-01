## 1. 数据模型与仓储

- [x] 1.1 新增 `sql/market-migrations/002_suspension_events.sql`：创建 `suspension_events` 表、`(stock_code, actual_resume_date)` 索引和日期完整性约束，不写入初始数据
- [x] 1.2 在 `electron/services/marketRepository.ts` 增加 `SuspensionEventRow`、`SuspensionEventInput` 类型及 `upsertSuspensionEvents`、`listSuspensionEvents`、`listOpenSuspensionEvents`、`closeSuspensionEvent` 等仓储函数
- [x] 1.3 增加停复牌 meta 读写封装：`suspension_synced_through`、`suspension_synced_at`、最近错误；保证重复刷新幂等
- [x] 1.4 补迁移与仓储单测：新库执行 001+002、旧库 v1 升 v2、重复 upsert 不产生重复行、关闭事件保留历史、日期非法时拒绝写入

## 2. 停复牌数据源适配器

- [x] 2.1 定义 `SuspensionProvider` / `SuspensionEventInput` 接口及代码、日期归一化纯函数；日期支持 `YYYY-MM-DD` 与带时间的源格式，代码统一为 6 位数字
- [x] 2.2 实现东方财富停复牌信息适配器：复用 `MarketHttpFetch`、现有 RPS 限速与请求头，处理分页、空结果和响应结构校验
- [x] 2.3 增加适配器 fixture 与单测：正常记录、脏行/非法代码、非法日期、空快照、分页截断、字段缺失
- [x] 2.4 用一次真实响应或固定 fixture 验证日期参数语义是“当日全量停牌快照”还是“当日新增公告”；确认结果并记录在实现注释中，若不成立按 design D6 改为按日累积模式
- [x] 2.5 确认适配器不会把实时行情零价格、K 线缺失或 `data_quality_issues.stale` 当作停牌证据

## 3. 刷新服务与新鲜度

- [x] 3.1 增加停复牌刷新常量与日期窗口纯函数：首次回补最近 30 个交易日、后续从游标次日补到最新交易日、获取上一交易日
- [x] 3.2 实现 `electron/services/marketSuspensionService.ts`：依赖注入、single-flight、按日期推进游标、复用限速器、失败不推进游标
- [x] 3.3 实现快照对账：写入当日停牌事件；仅在响应完整时按最新快照关闭缺席事件；保留明确复牌日；预计复牌时间不关闭区间
- [x] 3.4 实现数据状态计算 `ok / stale / unavailable`、最近成功采集时间，以及当日停牌数、新增停牌数、复牌数和清单查询
- [x] 3.5 实现复牌确认逻辑：明确复牌日优先；快照缺席次之；首根有效日线兜底；三者冲突时保留更早的已确认日期
- [x] 3.6 补服务单测：首次 30 日回补、游标只前进到成功日期、刷新失败保持旧事件、空/部分快照不关闭事件、single-flight、30 日窗口边界
- [x] 3.7 确认没有注册任何每日定时器；刷新只能由页面打开、手动刷新或增量前检查触发

## 4. 缺失分类与同步状态

- [x] 4.1 新增纯函数 `classifyIncrementalTasks()`：计算 `firstMissingDate`，合并停牌区间，判断整个缺失尾部是否被覆盖，输出真实缺口与 `suspension_covered`
- [x] 4.2 改造 `summarizeIncrementalTasks()`：保留任务总数/缺失断点统计，新增真实缺口数、停牌覆盖任务数、停牌覆盖最早断点
- [x] 4.3 为分类汇总增加按 `(latestTradeDate, sync_state 最大更新时间, suspension_events 最大更新时间)` 的缓存，避免 1 秒轮询重复全量分类
- [x] 4.4 扩展 `getStatus()`：返回新增停牌统计字段；停复牌数据不是 `ok` 时回退到原有全量口径
- [x] 4.5 修改 `incremental()`：启动前执行有界刷新；按分类结果判断 `behindCount`；只有停牌覆盖时返回成功且不启动调度
- [x] 4.6 修改 `computeIncrementalTaskKeys()`：跳过 `suspension_covered` 任务，但保留任务行和 `last_success_date`；复牌后重新纳入
- [x] 4.7 在日线任务写入新 bar 后关闭对应未关闭停牌事件，复牌日取该股票首根新增有效日线的日期
- [x] 4.8 补 `marketSync.test.ts` 用例：缺失首日恰为停牌首日、缺失早于停牌首日、停牌中夹带未覆盖交易日、只有停牌覆盖、复牌后恢复、数据不可用回退、全量任务口径不回归

## 5. 类型、IPC 与 preload

- [x] 5.1 在 `shared/types/index.ts` 增加 `SuspensionDataState`、`MarketSuspensionItem`、`MarketSuspensionStatus`，扩展 `MarketSyncStatus` 新字段和 `MarketDataAPI` 新方法
- [x] 5.2 在 `electron/ipcValidation.ts` 增加 `marketSuspensionStatus`、`marketSuspensionRefresh` 两个无入参 schema
- [x] 5.3 在 `electron/index.ts` 注册 `market:suspension:status` 与 `market:suspension:refresh` handler；补齐 `emptyMarketSyncStatus` 的新字段兜底
- [x] 5.4 在 `preload/index.ts` 的 `marketDataAPI` 暴露 `getSuspensionStatus()`、`refreshSuspensions()`
- [x] 5.5 补 IPC 契约测试：新通道无入参、返回值结构、异常时返回可渲染错误而不是未处理异常

## 6. 行情库页面

- [x] 6.1 扩展 `src/composables/useMarketDataSync.ts`：页面打开和手动刷新时触发停复牌刷新，刷新失败只记录错误、不阻塞同步状态轮询
- [x] 6.2 调整 `src/views/MarketDataView.vue` 增量卡片：展示真实最早缺失日期、真实待补任务数、停牌覆盖任务数和停牌覆盖最早断点；在“增量更新”标题后增加始终可见的“当日停复牌”文字链接，移除常驻停复牌区块
- [x] 6.3 新增“当日停复牌”弹窗：展示数据日期、数据状态、最近同步时间、停牌/新增停牌/复牌/停牌覆盖任务数量及停牌/复牌清单
- [x] 6.4 增加数据状态提示：`stale / unavailable` 在链接和弹窗内显示警告与保守口径说明；无停复牌时显示明确空状态
- [x] 6.5 补充弹窗样式与响应式布局，保证清单在大量停牌股时可滚动；弹窗打开/手动刷新时查询数据，不进入 1 秒轮询
- [x] 6.6 复核页面文案：区分“真实缺失”“停牌覆盖”“当日停牌/复牌”，不再把停牌首日显示为最早缺失日期

## 7. 验证与回归

- [x] 7.1 运行 `npm test`，确认新增和既有单测全部通过
- [x] 7.2 运行 `npm run typecheck`，确认主进程、preload、渲染进程类型一致
- [x] 7.3 运行 `npm run build:electron`，确认 `002_suspension_events.sql` 被复制到 `dist-electron/sql/market-migrations/`
- [x] 7.4 用临时内存库或测试库执行迁移，验证旧库升级后行情数据、任务断点和既有状态不受影响
- [x] 7.5 手工回归真实行情库：刷新停复牌数据后，停牌股不再拉低最早缺失日期；复牌后重新出现为真实待补
- [x] 7.6 手工回归数据源失败场景：断网或返回异常时页面显示数据不可用，缺失统计回退到旧口径且增量仍可执行
- [x] 7.7 全程复核没有新增自动调度器，也没有把停牌事件写进业务库 `stockanalyzer.db`
