# 计划：K 线查看页行情更新 tab

## 1. 背景与目标

- 关联 proposal：`add-market-kline-update-tab/proposal.md`
- 业务问题：单券补一段历史、或整市场补同一段历史，只能走全市场任务，粒度和区间都不匹配。
- 用户场景：在 K 线查看页第二个 tab 选范围（全市场/单只）与日期，点击更新后看到进度。
- 成功标准：数据源、空白间隔处理、因子与派生线口径与行情库一致；不产生任务；进度可见。
- 不在范围内：取消、断点续跑、退市证券的全市场覆盖、归档。

## 2. 现状与约束

- 行情库写入链路集中在 `marketDataSyncService`，缺口续拉在 `collectBarsWithResume`。
- 任务机制依赖 `sync_state` + 调度器，按全市场待补任务粒度设计。
- 约束：不新增表；不改任务调度；全市场只跑在市证券；不提供取消；不自动归档。

## 3. 总体架构

- 渲染进程：`MarketKlineView` 双 tab；更新 tab 调用 `marketDataAPI.updateKline` 并订阅进度事件。
- 主进程：IPC 维护步骤与总体进度快照并推送；`MarketSyncService.updateKlineRange` 复用内部下载与计算闭包，全市场在服务内逐只遍历。
- 数据流：搜狐 → `kline_daily_raw` → `adjust_factors` → `kline_weekly_raw` / `kline_monthly_raw`。

## 4. 模块设计

### 4.1 类型与常量

- `MarketKlineUpdateRequest`（`scope` / `stockCode?` / `startDate` / `endDate`）、`MarketKlineUpdateStep`、`MarketKlineUpdateProgress`（含总体字段）、`MarketKlineUpdateResult`（含失败列表）。
- `MARKET_KLINE_UPDATE_STEPS`：prepare / download / write / factors / periods / quality。

### 4.2 服务方法

- `updateKlineRange(request, onProgress?)`：
  - `scope = 'stock'`：直接执行单股流程。
  - `scope = 'market'`：`listSecurities({ activeOnly: true })` → 搜狐批量预取（50 只/批）→ 逐只本地写入与计算，单只异常计入失败列表。
- `collectBarsWithResume` 增加可选 `onProgress`，回传请求次数与已取得条数。

### 4.3 IPC 与前端

- `market:kline:update` 注册于 `electron/index.ts`，用 `klineUpdating` 与 `isRunning()` 双重互斥。
- `MarketKlineUpdatePanel.vue` 渲染范围切换、单只结果摘要与全市场总体进度（不展开步骤清单）；单只成功后向页面 emit，页面按代码匹配决定是否刷新图表。

## 5. 数据设计

- 无表结构变更；复用 `upsertDailyRaw`、`replaceAdjustFactors`、`rebuildDerivedPeriods`、`insertQualityIssues`。

## 6. 接口设计

- IPC invoke：`market:kline:update({ scope, stockCode?, startDate, endDate })`。
- 进度事件：`market:kline:update:progress({ stage, scope, steps, total, processed, successCount, failedCount, currentStockCode, currentStockName, bars, firstDate, latestDate, success, error, result })`。

## 7. 关键流程

1. 用户选范围与日期 → 点击开始更新 → 步骤初始化为 pending。
2. 单只：prepare 校验并收敛截止日；download 续拉并持续回传进度；write/factors/periods/quality 依次完成。
3. 全市场：对每只证券重复步骤 2，更新总体计数与当前证券；失败只记录。
4. done 事件带写入条数、日期区间、成功/失败计数；单只且同证券时图表自动刷新。

## 8. 非功能设计

- 可靠性：每次推送全量步骤快照；失败保留错误信息与失败样例。
- 一致性：因子全历史重算，避免任意区间增量的假设。
- 互斥：调度运行或更新进行中拒绝新请求。
- 限速：所有请求经服务内 3 req/s 限速器，逐只串行。

## 9. 风险与取舍

- [全市场耗时长] → 总体进度显示已处理/总数、当前证券与成功/失败数；不提供取消。
- [未来日期] → 收敛到最新交易日并回显实际区间。
- [与调度并发] → 拒绝请求。
- [退市股不在全市场范围] → 提示范围，退市股用单只更新。

## 10. 与 OpenSpec 工件的对应关系

- proposal 范围落到 3、4、6、7 节。
- 两个 delta 规格分别由 4.2、4.3 实现。
- design 的 D1~D8 对应 3、4、7、9 节。
- tasks 各组任务对应上述模块。
