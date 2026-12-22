## Context

自选股当前在 `StockEditor.vue` 表单、`SCHEMAS.watchlistAdd`、`database.addStock/updateStock` 以及 `watchlist_stocks` 表（`buy_threshold` / `sell_threshold` 均为 `NOT NULL`）全链路强制阈值必填且为正数。`StockItem.vue` 直接按 `stock.monitorEnabled` 渲染开关，`WatchlistView.vue` 的 `handleToggleMonitor` 不做任何校验直接持久化；价格高亮直接与阈值比较，`alertService.checkAndTriggerAlert` 也假设阈值始终为数字。

阈值只在价格监控与告警中有业务意义，添加自选股时不应阻断用户。本设计在保持既有「卖出阈值 > 买入阈值 > 0」与监控告警语义的前提下，把阈值改为可空，并把强校验前移到「开启监控」和「编辑已监控股票」这两个真正需要阈值的入口，同时在主进程提供权威防线。

## Goals / Non-Goals

**Goals:**

- 新增/编辑允许阈值同时留空并持久化为 `null`，不产生默认值。
- 阈值一旦填写必须成对且合法；开启监控前必须已填写且合法，否则界面明确提示且开关不打开。
- 主进程对 `watchlist:add` / `watchlist:update` 做类型与业务规则权威校验，防止绕过界面写入「监控开启但阈值缺失/非法」状态。
- 存量数据库无损迁移；空阈值展示为 `-`；价格高亮与告警遇空阈值安全跳过。

**Non-Goals:**

- 不改变告警触发方向判定（先判买入、再判卖出）、5 分钟去抖与系统通知格式。
- 不新增「一键跳转到编辑弹窗」「开启监控失败自动打开编辑框」等交互。
- 不支持只设置单边阈值；不新增数据库表或远程接口。
- 不修改证券名录数据模型与查询逻辑。

## Decisions

### 1. 阈值用真正可空字段，不使用哨兵值

`WatchlistStock.buyThreshold / sellThreshold`、`AddStockInput`、`UpdateStockInput` 统一为 `number | null`（更新入参可为 `undefined` 表示不修改）。数据库列改为可空。相比使用 `0` / `-1` / `NaN` 作为「未设置」哨兵，可空字段能直接表达业务语义，避免展示层、高亮和告警误把哨兵当价格比较，也不会污染既有 `> 0` 规则。

已同步的重复类型定义位置：`shared/types/index.ts`（如补充共享类型）、`electron/database.ts`、`preload/index.ts`、`src/types.ts`。`preload` 受 sandbox 限制只能 `import type`，因此只改类型声明，不引入运行时依赖。

### 2. 阈值合法性抽成共享纯函数，主进程按合并后状态校验

新增共享工具（如 `shared/utils/watchlistThresholds.ts`），定义：

- `isEmptyThreshold(value)`：`null` / `undefined` 视为空。
- `isValidThresholdPair(buy, sell)`：两者均为有限正数且 `sell > buy`。
- 校验规则：两项都空合法；仅一项为空、非正数/非有限数字、或 `sell <= buy` 均非法。
- 渲染层用于编辑表单校验、开启监控前即时拦截；主进程用于持久化前权威校验。

`addStock` 只接受「两项都空」或「合法成对」，新增记录监控固定为关闭。`updateStock` 在写库前读取存量记录，把传入字段（含显式 `null`）与存量值合并为最终状态，再执行规则：

- 阈值最终状态必须满足「都空」或「合法成对」；
- 若最终 `monitorEnabled === true`，阈值最终状态必须为合法成对；否则抛出 `INVALID_THRESHOLD` 错误；
- 校验在数据库写方法内完成，保证无论 IPC 还是测试直调都无法写入非法状态。

主进程 IPC 入口捕获并返回明确错误信息，界面收到失败后回滚开关并提示。相比只在渲染层拦截，可避免绕过表单或并发/旧数据导致的状态破坏；相比数据库 `CHECK` 约束，应用层校验能在失败时给出区分原因（缺一项/非正数/大小关系），且不会因历史库中可能存在的异常数据导致迁移失败。

### 3. IPC 校验新增保留 `null` 语义的校验器

现有 `v.optional` 将 `undefined` 与 `null` 都替换为 fallback，无法区分「未修改」与「清空阈值」。新增一个独立校验辅助（例如 `v.nullableNumber` 或 `v.optionalNullable(inner)`），语义为：`undefined` 原样返回，`null` 原样返回，其余交给内层 `v.number(..., { positive: true })`。不修改既有 `v.optional` 行为，避免影响其它通道。

- `SCHEMAS.watchlistAdd`：保留股票代码/名称规则；`buyThreshold` / `sellThreshold` 使用可缺省可空正数校验，处理器把 `undefined` 归一化为 `null`。
- 新增 `SCHEMAS.watchlistUpdate`：参数为 `(id: 正整数, updates: object)`；`updates` 中两个阈值可缺省、显式 `null` 或正数，`monitorEnabled` 可缺省或布尔；`watchlist:update` 由裸 `ipcMain.handle` 改为 `handleValidated` 注册。

### 4. 界面交互：表单可选、开关受控

- `StockEditor.vue`：输入框为空或仅空白时按 `null` 处理；两项都空直接通过；任一项非空时要求两项同时为有效正数且 `sell > buy`。保存事件携带 `null`。编辑已监控股票时，若清空/改成非法阈值，由主进程拒绝并把错误消息显示在表单（或由父组件 toast）；界面体验上提示「请先关闭监控再清空阈值」。
- `StockItem.vue` 开关改为受控交互：用户点击只发出「请求切换到 `!stock.monitorEnabled`」事件，不先让原生 checkbox 自行翻转；父组件通过 store 更新成功后由 props 驱动开关变化，失败或校验不通过时保持原状态，避免出现「界面已开、实际未开」。
- `WatchlistView.vue` 的 `handleToggleMonitor` 改为异步：目标为开启时先用共享规则检查当前 `stock` 的两项阈值；缺失或不合法则用 `showToast` 提示（如「请先填写有效的买入阈值和卖出阈值，再开启监控」），不调用 `updateStock`。校验通过后调用 `updateStock`，失败捕获错误并 toast。
- `SecuritiesDirectoryView.vue` 复用 `StockEditor` 的流程无需额外字段；保存空阈值可直接成功，失败仍展示 `saveError`。

### 5. 空阈值展示与告警安全

- 列表阈值列已使用 `formatPriceWithCode`，`formatPrice(null)` 本身返回 `-`，仅需确保类型传递与 `rowToWatchlistStock` 正确返回 `null`。
- `StockItem.vue` 的 `getPriceColorClass` 仅在对应阈值非空时比较；阈值都空返回不高亮。
- `alertService.checkAndTriggerAlert` 在 `!monitorEnabled` 后增加「任一阈值为空直接 return」，保持函数对异常数据静默安全，不发送 `alert:trigger`、不弹系统通知。

### 6. 数据库迁移：版本化重建表

新增 `sql/migrations/002_optional_watchlist_thresholds.sql`，使用 SQLite 标准重建流程：

1. 创建 `watchlist_stocks_new`，`buy_threshold REAL`、`sell_threshold REAL` 去掉 `NOT NULL`，其余列、约束与默认值保留（`monitor_enabled` 默认值采用 `0`，与新增默认关闭及「无阈值不得监控」一致）。
2. `INSERT INTO ... SELECT` 全量复制原表所有列（含 `id`、时间戳、`monitor_enabled`、`sort_order`），保持主键和顺序。
3. 删除旧表，将新表重命名为 `watchlist_stocks`。
4. 重建 `idx_watchlist_stocks_monitor_enabled` 与 `idx_watchlist_stocks_stock_code`。

迁移由既有 `runMigrations` 在单个事务中执行，并以 `PRAGMA user_version` 记录版本确保只执行一次；`initDatabase` 已有迁移前备份机制。新库同样依次执行 `001` 与 `002`。

## Risks / Trade-offs

- [历史库存在异常阈值数据（如 `sell <= buy`）] → 迁移只放宽可空约束、不改写既有数据，不会阻断启动；后续告警/高亮仍按数值比较，开启监控校验会要求用户修正。
- [界面未捕获主进程错误导致开关状态与数据库不一致] → 开关改为受控模式，父组件只在 store 更新成功后依赖新 props 渲染；失败时 toast 并保持关闭。
- [其他调用方仍假设阈值为 `number`] → 通过 TypeScript 全量类型检查定位所有 `buyThreshold` / `sellThreshold` 使用点（表单、列表高亮、告警、测试夹具），逐一补空值处理；`alertService` 与 `StockItem` 做防御式判断。
- [编辑已监控股票时清空阈值被后端拒绝但表单提示不明确] → 主进程返回包含原因的错误消息，界面展示该消息；必要时补充前端预校验提示先关闭监控。
- [迁移重建表影响自增序列] → `INSERT` 显式带入原 `id`，SQLite 会同步 `sqlite_sequence` 到最大已插入 id；测试覆盖迁移后新增记录 id 不与存量冲突。

## Migration Plan

1. 发布包含 `002_optional_watchlist_thresholds.sql` 的版本；应用启动时 `initDatabase` 检测到待执行迁移，先备份数据库文件，再执行重建表迁移。
2. 迁移失败整体回滚，应用保留旧结构并记录错误；回滚策略为恢复迁移前自动备份或回退应用版本（旧版本仍可读取重建后的表，因为列名与类型兼容且存量行非空）。
3. 回滚验证：若需降级，需确保不存在空阈值行，否则旧版本 `NOT NULL` 假设可能报错；正常情况下不建议在产生空阈值数据后降级。

## Open Questions

- 无。提示文案与交互按「开启监控时 toast 提示、不自动打开编辑弹窗」执行；若后续希望失败时直接打开编辑弹窗，可在不改数据契约的前提下追加交互。
