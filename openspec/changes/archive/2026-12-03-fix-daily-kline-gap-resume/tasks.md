## 1. 日期探针（东财，只取日期）

- [x] 1.1 新增 `electron/services/marketGapNavigator.ts`：`fetchNavigationDates(deps, security, start, end)` 调用东财 `push2his`（`secid = 1.<code>` / `0.<code>`、`klt=101&fqt=0`、只解析 `f51` 日期列、`lmt` 取大值），返回升序日期数组；网络或结构异常返回 `null`（不抛错）
- [x] 1.2 在 `marketDataSyncService` 的依赖注入中加入可选 `navigator`，默认使用 1.1 的实现，测试可注入假实现
- [x] 1.3 单测：正常解析、空响应、非 200/结构异常返回 `null`、不发起任何写库调用

## 2. 续拉与起点校准

- [x] 2.1 在 `marketDataSyncService` 中拆出单次请求函数，并新增续拉循环：响应非空则写入并推进 `cursor = 末行 + 1`，追平 `endDate` 即结束
  - 实现为 `collectBarsWithResume()`，`fetchBars()` 增加 `cache` 选项（首次可命中增量预取缓存，后续直连）
- [x] 2.2 响应为空（或只含锚点行、`newBars` 为空）时进入缺口导航：取探针轴中 `>= cursor` 的第一个日期作为搜狐起点；该日搜狐仍空时把指针推进到下一个日期
- [x] 2.3 起点 MUST NOT 回退缓冲：续拉起点只能是探针给出的「有数据日」；锚点请求仍以 `last_success_date` 为下界，保持除权判定口径
- [x] 2.4 增加预算常量（单证券续拉请求上限、逐日探测窗口上限）与退市跳过（`is_active = 0` 不续拉）
  - `GAP_RESUME_MAX_REQUESTS = 30`、`GAP_RESUME_MAX_DAILY_PROBES = 250`、`STALLED_LOOKBACK_TRADING_DAYS = 30`
- [x] 2.5 降级路径：探针为 `null` 时按本地交易日历逐日探测（单日窗口），单日空即记为已证空
- [x] 2.6 单测：截断后续拉到最新交易日、探针日搜狐为空时指针推进、预算耗尽时按无更多数据处理、正常证券仍只发 1 次请求、追加区间与已写入区间不重叠
  - 见 `tests/unit/marketGapResume.test.ts`
- [x] 2.7 补「追平判定 / 当日未发布 / 确认无更多数据」三条边界
  - 实测 `000045 深纺织Ａ`：搜狐当日数据尚未发布，旧写法把断点停在昨天并每次运行重复探测、反复写 gap 与告警
  - 修正为：起点等于最新交易日时仍请求一次；当日未发布不记缺口、不推进断点；探针确认无更多数据时记缺口并推进断点（保留「预算耗尽」路径的断点）

## 3. 缺口记录

- [x] 3.1 `marketQuality` 增加缺口原因常量与构造函数，`detail` 区分「数据源缺失」与「两源均无」
  - `GAP_REASON_SOURCE_MISSING` / `GAP_REASON_BOTH_MISSING` / `buildGapIssues()`
- [x] 3.2 `marketRepository` 的质量写入改为同键覆盖（同一 `(stock_code, trade_date, issue_type)` 先删后插），保留 `GAP_ISSUE_LIMIT` 上限
- [x] 3.3 `collectRawIssues` 在本次无新增 bar 时也要记录缺口：用本地交易日历与库内实际 bar 求差，且只对「本次已请求过的区间」记录，避免把尚未请求的区间误记为 gap
  - 由 `recordResumeGaps()` 基于 `coveredRanges` 完成，独立于 `newBars` 是否为空
- [x] 3.4 单测：同键重复写入只保留一行、`detail` 分类正确、上限生效、未请求区间不产生 gap
- [x] 3.5 确认不新增 IPC 与页面展示：gap 只落库，通过 SQL 查询核对

## 4. 存量断点停滞自愈

- [x] 4.1 `marketRepository` 新增查询：列出 `raw_daily` 且 `success`、`last_success_date` 落后最新交易日超过阈值、库内最大 `trade_date` 等于 `last_success_date`、且证券在市（`is_active = 1`）的任务键
  - `listStalledRawDailyTasks()`
- [x] 4.2 `marketDataSyncService` 启动时（与 `migrateToSingleDailyTask()` 同处）把这些任务置为 `pending`，保留断点，记录日志数量
  - `healStalledDailyTasks()`
- [x] 4.3 单测：卡死任务被置 `pending`、已追平任务保持 `success`、命中任务的 K 线与因子数据不被删除

## 5. 回归与验证

- [x] 5.1 运行 `npm test` 与 `npm run typecheck`（含 electron 侧 `tsc -p tsconfig.node.json`），确认新增与既有用例全部通过
  - 结果：`npm test` 85 个文件 / 691 用例全绿（含新增 12 条缺口续拉用例）；`vue-tsc` 与 electron 侧 `tsc` 均无错误
- [x] 5.2 用本机库做一次只读核对：升级后应识别出 73 只停滞任务；对其中 `160618`、`510090` 验证续拉后 `last_success_date` 推进到最新交易日，且 2019 年以后数据补齐
  - 只读核对：最新交易日 `2026-12-02`、阈值 `2026-10-21` 时命中 **75** 个停滞任务（**73 只基金** + 2 只在市长时间停牌股票 `688496`/`002717`）；`160618` 断点 `2018-08-13`（430 根）、`510090` 断点 `2018-09-06`（1769 根）
  - 实际补齐需要运行应用写库，验证并入 5.4 手工回归
- [x] 5.3 运行 `openspec validate fix-daily-kline-gap-resume --strict`，确认规格无校验错误
- [x] 5.4 手工回归：启动应用后确认停滞任务变为 `pending`；点「开始/继续」观察补齐过程；K 线页确认 `160618` 可显示 2019 年至今数据；用 SQL 查询 `data_quality_issues` 确认 2018 年缺口与 `510090 / 2018-09-10` 的「数据源缺失」记录（页面不展示）；已有股票任务状态与数据不变
