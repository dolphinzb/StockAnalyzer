## Why

「K线查看」页目前只能读库：用户发现某只证券的 K 线缺失或过期时，只能去「行情库」页触发全量/增量任务，无法按「指定证券」或「指定区间」补数。行情库的任务机制以全市场待补任务为粒度，既不能只补一只，也不能指定任意历史区间。

## What Changes

- 把「K线查看」页拆成两个 tab：`K线查看`（现有只读图表）与 `行情更新`（新增）。
- 新增 `行情更新` tab：选择范围（全市场 / 单只证券）、起始日期与截止日期后点击「开始更新」，直接拉取并计算，不创建任务、不写 `sync_state`、不启动调度器。
- 范围语义：
  - `market`：遍历本地证券名录中的**在市证券**（`is_active = 1`），逐只执行同一套更新流程；单只失败只计入失败数，不中断其余证券。
  - `stock`：只更新指定证券。
- 新增 IPC `market:kline:update` 与进度事件 `market:kline:update:progress`；进度事件始终携带 6 步快照作为当前阶段来源，全市场范围额外推送总体进度（总数、已处理、成功/失败、当前证券）。页面单只范围只显示「更新中」与结果，全市场范围显示总体进度与当前阶段文案，均不展开步骤清单。
- 数据源与行情库一致：搜狐 `hisHq` 原始日线；空白间隔处理复用行情库现有的「游标推进 + 日期探针续拉」实现，不另写一套下载器。
- 全市场先按搜狐批量接口预取（50 只/批），再逐只本地计算；所有请求复用行情库限速器（默认 3 req/s），不新增并发池。
- 批量解析容错：单个条目 `status` 异常只跳过该证券，保留同批其它证券数据，不再整批失败（同时修正行情库增量预取的现有行为）。
- 更新完成后按行情库口径重建复权因子、周/月派生线并记录质量异常；同证券的图表 tab 自动刷新。

## Capabilities

### New Capabilities

- `market-kline-update`: 全市场或单只证券指定区间的直接更新通道、步骤与总体进度、写入语义。

### Modified Capabilities

- `market-kline-view`: 页面由单一图表视图改为「K线查看 / 行情更新」双 tab，并说明更新 tab 的范围选择与完成后刷新行为。

## Impact

- `shared/types/index.ts`：更新请求/结果/步骤/进度类型、步骤常量与 IPC 通道。
- `electron/ipcValidation.ts`：`market:kline:update` 入参校验（范围枚举、单只时必填代码、日期格式）。
- `electron/services/marketDataSyncService.ts`：新增 `updateKlineRange`，复用 `collectBarsWithResume`、因子重建与派生线重建；全市场在服务内遍历在市证券。
- `electron/services/sohuKlineClient.ts`：批量解析跳过异常条目而非整批抛错，`market-data-sync` 的批量响应语义同步修改。
- `electron/index.ts`、`preload/index.ts`：IPC 注册、进度推送与 API 暴露。
- `src/views/MarketKlineView.vue`、新增 `src/components/MarketKlineUpdatePanel.vue`：双 tab、范围切换与更新面板。
- 测试：IPC 契约、单只区间更新、全市场遍历与失败隔离、空白间隔续拉、计算口径。
