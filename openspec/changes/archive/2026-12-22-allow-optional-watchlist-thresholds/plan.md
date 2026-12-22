# 计划：自选股阈值可选与开启监控校验

## 1. 背景与目标

- 关联 proposal：`openspec/changes/allow-optional-watchlist-thresholds/proposal.md`
- 业务问题：新增自选股强制填写买入/卖出阈值，阻断只想先观察行情的用户；阈值真正的作用是开启价格监控与告警。
- 用户场景：添加自选股时可不填阈值；之后编辑补填阈值；点击监控开关时若阈值缺失或不合法，系统提示并保持关闭；填写完整后正常开启监控。
- 成功标准：新增/编辑可保存空阈值；开启监控前校验并提示；主进程拒绝非法组合；存量库无损迁移；空阈值展示 `-` 且不误触发高亮/告警。
- 不在范围内：单边阈值、自动打开编辑弹窗、告警规则/通知格式变更、名录数据模型变更。

## 2. 现状与约束

- 当前系统行为：
  - `src/components/StockEditor.vue` 表单必填两项正数且 `sell > buy`，提交 `Number(...)`。
  - `electron/ipcValidation.ts` 的 `SCHEMAS.watchlistAdd` 要求两项为数字；`watchlist:update` 未接入 `handleValidated`。
  - `electron/database.ts` 的 `WatchlistStock` / `AddStockInput` 阈值均为 `number`，`watchlist_stocks` 两列 `NOT NULL`。
  - `src/views/WatchlistView.vue` 的 `handleToggleMonitor` 直接调用 `store.updateStock(stockId, { monitorEnabled: enabled })`。
  - `src/components/StockItem.vue` 直接用阈值比较做价格高亮；`electron/services/alertService.ts` 直接比较阈值判定 BUY/SELL。
- 现有模块/接口/数据表：`watchlist:get/add/update/delete/reorder`、`src/stores/watchlist.ts`、`sql/migrations/001_init.sql`、`electron/migrations.ts` 迁移执行器（单事务 + `PRAGMA user_version` + 迁移前备份）。
- 技术约束：Electron + Vue3 + Pinia + TypeScript；preload 以 sandbox 运行只能 `import type`，禁止运行时导入本地模块；渲染进程与主进程共享 `shared/` 纯类型/工具。
- 依赖系统：`electron-log`、SQLite 引擎 `electron/sqliteEngine.ts`；测试框架 Vitest。

## 3. 总体架构

- 架构风格：沿用现有 Electron 三层结构（渲染进程视图/组件/store → preload IPC 桥 → 主进程 IPC handler/校验/数据库），共享纯工具承载阈值规则。
- 模块划分：
  - 共享领域规则：新增阈值校验纯函数模块，供渲染层预检与主进程权威校验复用。
  - IPC 契约层：`ipcValidation.ts` 扩展可空校验保留 `null` 语义，`watchlist:update` 接入统一校验。
  - 数据持久层：`database.ts` 类型可空、写库前校验合并状态、`002` 迁移重建表。
  - 展示与交互层：`StockEditor.vue`、`StockItem.vue`、`WatchlistView.vue`、`SecuritiesDirectoryView.vue`、`alertService.ts`。
- 与现有系统的边界：不改行情抓取、排序、名录查询、去抖与通知格式；空阈值只影响监控开启条件、展示占位与告警跳过。
- 关键数据流：
  - 新增：表单（空→`null`）→ `store.addStock` → IPC `watchlist:add`（schema 校验类型）→ `addStock`（成对规则校验）→ SQLite。
  - 开启监控：开关请求 → `WatchlistView` 预检（共享规则）→ 失败 toast 保持关闭；通过则 `updateStock` → IPC `watchlist:update`（schema + 合并状态权威校验）→ SQLite → store 更新 props。
- 关键调用链：`StockEditor.emit('save')` → `WatchlistView.handleSaveStock` / `SecuritiesDirectoryView.handleEditorSave` → `watchlistStore.addStock/updateStock` → `preload` → `electron/index.ts` → `database.addStock/updateStock`。

## 4. 模块设计

### 4.1 阈值规则模块（新增 `shared/utils/watchlistThresholds.ts`）

- 职责：集中定义阈值空值判断、成对合法性与最终状态校验；前后端共用。
- 输入：`buy: number | null | undefined`、`sell: number | null | undefined`、可选 `monitorEnabled`。
- 输出：校验结果或抛错用错误消息（区分：需同时填写、必须为正数、卖出必须高于买入、开启监控需有效阈值）。
- 依赖：无运行时依赖。
- 状态变化：无（纯函数）。
- 异常处理：返回结构化结果/错误文案，由调用方决定 UI 提示或抛 `INVALID_THRESHOLD`。

### 4.2 数据库与迁移模块（`electron/database.ts`、`sql/migrations/002_optional_watchlist_thresholds.sql`）

- 职责：可空读取映射、写入前合并校验、无损放宽列约束。
- 输入：`AddStockInput` / `UpdateStockInput`，阈值支持 `number | null`（更新可为 `undefined`）。
- 输出：`WatchlistStock`（阈值 `number | null`）。
- 依赖：共享阈值规则、迁移执行器。
- 状态变化：新增/更新 `watchlist_stocks`；迁移重建表结构。
- 异常处理：非法阈值/监控组合抛 `INVALID_THRESHOLD: ...`，不执行写 SQL；迁移失败由 `runMigrations` 回滚。

### 4.3 IPC 校验模块（`electron/ipcValidation.ts`、`electron/index.ts`、`preload/index.ts`）

- 职责：校验运行时类型并保留 `null` 清空语义；把新增/更新业务校验结果回传渲染层。
- 输入：`watchlist:add` 输入对象；`watchlist:update` 的 `(id, updates)`。
- 输出：校验后的参数或结构化 `ValidationError`；业务错误 `INVALID_THRESHOLD`。
- 依赖：现有 `v.*` 校验器；新增可空正数/布尔校验辅助。
- 状态变化：无；只做参数转换与错误返回。
- 异常处理：`watchlist:update` 改为 `handleValidated`；无记录抛 `STOCK_NOT_FOUND`；阈值错误原样抛出并记日志。

### 4.4 渲染层展示与交互（`StockEditor.vue`、`StockItem.vue`、`WatchlistView.vue`、`stores/watchlist.ts`、`views/SecuritiesDirectoryView.vue`）

- 职责：表单允许留空并转换为 `null`；开启监控预检与 toast 提示；受控开关避免视觉与状态不一致；列表占位与高亮安全。
- 输入：用户输入、`WatchlistStock`、切换请求。
- 输出：调用 store 的输入；提示文案。
- 状态变化：`stocks` 更新由 store 驱动；失败不改监控状态与开关显隐。
- 异常处理：`handleToggleMonitor` 捕获 `updateStock` 错误并 `showToast`；`StockEditor` 显示或向上传递校验错误。

### 4.5 告警模块（`electron/services/alertService.ts`）

- 职责：监控关闭或阈值缺失时安全跳过告警。
- 输入：`WatchlistStock`、当前价格。
- 输出：符合既有规则时发送 `alert:trigger` 与系统通知。
- 依赖：无新增依赖。
- 状态变化：去抖 Map 仅在有效阈值触发后写入。
- 异常处理：任一侧阈值为空直接返回，不抛错。

## 5. 数据设计

- 新增/修改表：修改 `watchlist_stocks`，`buy_threshold REAL` 与 `sell_threshold REAL` 允许 `NULL`；其余列不变；`monitor_enabled` 默认值设为 `0`。
- 字段说明：
  - `buy_threshold`：监控下限（买入告警阈值），`NULL` 表示未设置；非空时须 > 0 且小于 `sell_threshold`。
  - `sell_threshold`：监控上限（卖出告警阈值），`NULL` 表示未设置。
  - 应用层不变量：两项同时为 `NULL` 或同时为有效正数且 `sell > buy`；`monitor_enabled = 1` 时阈值必须为有效成对值。
- 索引设计：重建既有 `idx_watchlist_stocks_monitor_enabled`、`idx_watchlist_stocks_stock_code`。
- 数据生命周期：空阈值可长期保存；可随时编辑补全或清空（清空前需关闭监控）；迁移不改写存量值。
- 迁移方案：`002_optional_watchlist_thresholds.sql` 采用「建新表 → 全列复制（含 id/sort_order/时间戳）→ 删旧表 → 重命名 → 重建索引」，由迁移执行器包裹在单事务中，`PRAGMA user_version` 升级到 2。回滚依赖迁移前自动备份或应用回退（回退前需确保无空阈值行）。

## 6. 接口设计

### 6.1 内部接口

- `watchlist:add`（`ipcRenderer.invoke`）：
  - 请求：`AddStockInput`，阈值可省略或为 `null`，非空须正数。
  - 响应：创建的 `WatchlistStock`。
  - 错误：`ValidationError`（字段类型/格式）；`INVALID_THRESHOLD`（成对或大小关系非法）。
- `watchlist:update`（`ipcRenderer.invoke`）：
  - 请求：`id` 正整数；`updates` 支持 `buyThreshold? / sellThreshold?: number | null`、`monitorEnabled?: boolean`；`undefined` 表示不修改，`null` 表示清空。
  - 响应：更新后的 `WatchlistStock`。
  - 错误：`ValidationError`；`INVALID_THRESHOLD`（合并状态不合法或开启监控缺有效阈值）；`STOCK_NOT_FOUND`。
- 共享类型字段：`WatchlistStock.buyThreshold / sellThreshold: number | null`；`AddStockInput` 两字段为 `number | null`；`UpdateStockInput` 为 `number | null | undefined`。

### 6.2 外部接口

- 无新增外部 API；行情抓取 provider 与通知接口保持不变。

## 7. 关键流程

- 正常流程（新增空阈值）：表单留空 → 提交 `null` → `watchlistAdd` 放行 → `addStock` 判定成对为空合法 → 插入 `NULL` → 列表阈值列显示 `-`。
- 正常流程（补填阈值）：编辑股票填入 `buy=10, sell=20` → 校验通过 → `updateStock` 合并后合法且监控保持原状 → 持久化。
- 开启监控流程：未监控股票点击开关 → 目标开启 → 预检阈值完整合法 → 调用 `updateStock({ monitorEnabled: true })` → 数据库按合并状态复核通过 → 开关开启、store 更新。
- 异常流程（开启监控失败）：预检不通过 → `showToast('请先填写有效的买入阈值和卖出阈值，再开启监控')` → 不调用更新；若预检绕过则主进程返回 `INVALID_THRESHOLD`，界面 toast 且受控开关保持关闭。
- 异常流程（已监控清空阈值）：编辑提交空/非法阈值 → 主进程合并状态为监控开启且阈值非法 → 拒绝并提示先关闭监控或补全阈值。
- 时序说明：开关点击不先改变本地状态，只有 store 更新成功后才以新 props 反映为开启。

## 8. 非功能设计

- 性能目标：阈值校验为纯内存 O(1)，迁移为单表复制，规模很小；不增加刷新链路开销。
- 可靠性：迁移事务回滚 + 已有迁移前备份；数据库写方法最终校验防绕过；受控 UI 避免状态漂移。
- 可观测性：沿用主进程 `log.info/error` 记录 IPC 入参与错误，错误包含 `INVALID_THRESHOLD` 标识。
- 安全设计：不新增外部请求；继续依赖现有 IPC 入参校验，防非法类型与非法数值写入。
- 兼容性：存量行非空阈值保持可读写；旧版本若回退需注意 `NOT NULL` 与空阈值数据的兼容风险。

## 9. 风险与取舍

- 已确认决策：阈值采用真可空；成对填写；开启监控时校验并仅提示不自动跳转；主进程权威校验放在数据库写方法；不增加数据库 CHECK 约束避免历史数据阻断迁移。
- 待确认问题：无。
- 风险及缓解：见 `design.md`；补充迁移回滚与空阈值告警静默的回归测试。
- 回滚方案：回退应用版本前先恢复迁移前备份或确认不存在空阈值记录；保持 `001` 迁移文件不变以确保回滚路径可读。

## 10. 与 OpenSpec 工件的对应关系

- proposal 中的范围如何落到本计划：
  - 可选保存与成对规则 → 4.1、4.2、5；
  - 开启监控校验与提示 → 4.3、4.4、7；
  - 可空迁移与展示/告警安全 → 4.2、4.5、5、8；
  - 名录页与 IPC 规格修改 → 4.3、4.4。
- specs 中的场景由哪些模块/接口实现：
  - `watchlist-thresholds`：表单（4.4）、IPC/database（4.2–4.3）、迁移（4.2/5）、展示与告警（4.4–4.5）；
  - `securities-directory-ui`：`SecuritiesDirectoryView` 复用 `StockEditor`（4.4）；
  - `ipc-input-validation`：`SCHEMAS.watchlistAdd/watchlistUpdate` 与 `handleValidated`（4.3）。
- design.md 中的关键决策如何展开：可空字段、共享纯函数、保留 `null` 的 IPC 校验器、受控开关、空值安全、表重建迁移分别在模块 4.1–4.5 与数据设计 5 中实现。
- tasks.md 中的任务如何对应模块、接口、数据变更：任务组按共享规则/数据迁移、IPC、渲染层、测试与规格校验拆分，逐项覆盖上述模块与接口改动。
