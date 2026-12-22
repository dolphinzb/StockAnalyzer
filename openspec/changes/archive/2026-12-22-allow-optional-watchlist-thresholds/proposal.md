## Why

当前新增自选股必须先填写买入/卖出阈值，用户只想先观察行情、稍后再设提醒时被表单阻断。阈值本质上是开启价格监控的前提，而不是加入自选股的前提；因此应允许先添加、后按需设置，并在真正开启监控时强制校验完整性与合法性。

## What Changes

- 新增/编辑自选股时允许买入阈值（下限）与卖出阈值（上限）同时留空并保存为未设置；系统不再要求添加时必填，也不写入任何默认或臆造阈值。
- 若用户填写阈值，仍须成对填写且满足「卖出阈值 > 买入阈值 > 0」；只填一项或数值关系非法时拒绝保存，避免半套阈值。
- 开启监控开关时校验当前股票是否已填写完整且合法的上下限。缺失或不合法时不开启监控，保持开关关闭并提示用户先填写阈值；提示方式为界面明确提示。
- 主进程在 `watchlist:add` / `watchlist:update` 执行权威校验：新增允许空阈值；更新时按合并后的最终状态校验；开启监控或保持监控开启时阈值必须完整合法，否则返回明确错误。界面校验失败时回滚开关状态并提示。
- 自选股阈值在数据库与类型中改为可空；新增迁移放宽阈值列的 `NOT NULL` 约束并保留存量数据与顺序。空阈值在列表阈值列展示占位符（`-`），阈值相关价格高亮与价格告警在阈值缺失时安全跳过，不误触发告警。
- 名录页「加入自选」继续复用新增弹窗且阈值输入框为空，但允许不填阈值直接保存。

## Capabilities

### New Capabilities
- `watchlist-thresholds`: 自选股买入/卖出阈值的可选保存、开启监控前的完整性校验与提示、可空持久化，以及空阈值下的展示与告警安全行为。

### Modified Capabilities
- `securities-directory-ui`: 名录页加入自选复用新增弹窗时，阈值由必填改为可选，仍不写入默认阈值。
- `ipc-input-validation`: `watchlist:add` 接受缺省或 `null` 阈值；新增 `watchlist:update` 入参校验，并明确阈值成对合法性及开启监控时阈值完备性的主进程校验。

## Impact

- 前端类型与视图：`src/types.ts`、`src/components/StockEditor.vue`、`src/components/StockItem.vue`、`src/views/WatchlistView.vue`、`src/views/SecuritiesDirectoryView.vue`。
- 共享校验与主进程类型/逻辑：`shared/types/index.ts`、`electron/database.ts`、`electron/ipcValidation.ts`、`electron/index.ts`、`preload/index.ts`。
- 价格告警：`electron/services/alertService.ts`。
- 数据库迁移：新增 `sql/migrations/002_optional_watchlist_thresholds.sql`，重建 `watchlist_stocks` 使 `buy_threshold` / `sell_threshold` 可空并保留既有行、主键与 `sort_order`。
- 测试：数据库迁移与持久化、IPC 校验与监控开启规则、阈值可选编辑/提示、空阈值展示与告警安全相关单测补充。
