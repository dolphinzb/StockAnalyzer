# 计划：K 线页「行情更新」覆盖退市证券

## 1. 背景与目标

- 关联 proposal：`openspec/changes/extend-market-kline-update-to-delisted/proposal.md`
- 业务问题：直连更新通道的全市场范围只覆盖在市证券，退市股仍需依赖「行情库」页的全量回填任务批量补数。
- 用户场景：用户在「K线查看 → 行情更新」中选择全市场，并切换到「退市」补全退市股历史；或在单只范围搜索一只退市股直接补数。
- 成功标准：在市/退市两种全市场范围都能正确选目标、执行并统计；单只退市股可搜索、可带入、可更新；全程不创建任务、不改 `sync_state`。
- 不在范围内：删除行情库页面、改造全量回填/调度器、提供取消/暂停、按行业或交易所细分范围。

## 2. 现状与约束

- 当前系统行为：
  - `updateKlineRange` 的 `market` 分支固定 `listSecurities(db, { activeOnly: true })`。
  - `stock` 分支通过 `getSecurity` 取证券，本身不限制退市。
  - 更新面板搜索写死 `status: 'active'`，且 `selectedCode` / `selectedName` 只在初始化读取 prop。
  - 全量回填通过 `delisted_codes` 任务 + `listSecurities(db)` 为退市股建日线任务，退市股不启用缺口续拉。
- 现有模块/接口：
  - `shared/types/index.ts`：`MarketKlineUpdateRequest`、`MarketKlineUpdateScope`、IPC 类型。
  - `electron/ipcValidation.ts`：`marketKlineUpdateValidator`。
  - `electron/services/marketDataSyncService.ts`：`updateKlineRange`、`updateSingleRange`、`prefetchRangeBars`。
  - `electron/services/marketRepository.ts`：`listSecurities`、`getSecurity`。
  - `src/components/MarketKlineUpdatePanel.vue`、`src/views/MarketKlineView.vue`。
- 技术约束：沿用行情库限速器与搜狐批量预取；不新增数据库表；不并发写入行情库。
- 性能约束：退市股数量多且数据源常无数据，单次全市场退市更新可能耗时较长；沿用现有串行/限速与批量预取。
- 依赖系统：搜狐原始日线、交易日历缓存、本地 `market_data.db`。

## 3. 总体架构

- 架构风格：现有 Electron 主进程服务 + 渲染层面板，沿用 `marketDataAPI` IPC 通道。
- 模块划分：
  - 类型/契约层：`shared/types` 增加 `universe`。
  - 校验层：`ipcValidation` 补默认值与枚举。
  - 服务层：`updateKlineRange` 按 `universe` 选目标，复用 `updateSingleRange`。
  - 仓储层：`listSecurities` 增加退市筛选。
  - 渲染层：更新面板增加在市/退市单选、搜索包含退市、同步图表选中项。
- 与现有系统的边界：不触碰任务表、控制状态、调度器与全量回填流程。
- 关键数据流：页面选择范围 → IPC 校验 → 服务选目标 → 批量预取/单只续拉 → 写原始日线 → 因子/周月线/质量检查 → 进度事件 → 页面展示。
- 关键调用链：`MarketKlineUpdatePanel.startUpdate` → `window.marketDataAPI.updateKline` → `market:kline:update` → `updateKlineRange` → `listSecurities` / `updateSingleRange`。

## 4. 模块设计

### 4.1 类型与契约

- 职责：定义范围枚举与请求字段。
- 输入：无。
- 输出：`MarketKlineUpdateUniverse`、`MarketKlineUpdateRequest.universe?`。
- 依赖：无。
- 状态变化：无。
- 异常处理：旧调用方不传 `universe` 时由校验层和服务层兜底为 `active`。

### 4.2 IPC 校验

- 职责：校验 `scope`、`stockCode`、`universe`、日期。
- 输入：渲染进程请求对象。
- 输出：补全默认值后的 `MarketKlineUpdateRequest`。
- 依赖：`shared/types`。
- 状态变化：无。
- 异常处理：非法枚举、单只缺代码、日期倒置返回校验错误。

### 4.3 同步服务

- 职责：按 `scope` 与 `universe` 选目标并执行区间更新。
- 输入：`MarketKlineUpdateRequest`。
- 输出：`MarketKlineUpdateResult` 与进度事件。
- 依赖：`listSecurities`、`getSecurity`、`collectBarsWithResume`、因子/派生线/质量检查。
- 状态变化：只写行情数据，不写任务与控制状态。
- 异常处理：单只失败记入 `failures` 并继续；退市股无数据按 0 条成功处理。

### 4.4 更新面板

- 职责：范围选择、在市/退市选择、单只搜索、预填、进度与结果展示。
- 输入：用户操作、`selectedCode` / `selectedName` prop。
- 输出：IPC 请求、页面状态。
- 依赖：`marketDataAPI.listSecurities`、`marketDataAPI.updateKline`、`onKlineUpdateProgress`。
- 状态变化：`scope`、`universe`、`selectedCode`、`selectedName`、`keywordInput`。
- 异常处理：API 不可用、更新失败、候选为空时给出可读提示；退市无数据展示 0 条而非失败。

## 5. 数据设计

- 新增/修改表：无。
- 字段说明：无数据库字段变化。
- 索引设计：无。
- 数据生命周期：沿用现有 `kline_daily_raw`、`adjust_factors`、周/月线表。
- 迁移方案：无数据库迁移；仅新增可选请求字段。

## 6. 接口设计

### 6.1 内部接口

- 接口名：`listSecurities(db, options)`。
- 调用方：`updateKlineRange`。
- 请求/响应：新增 `delistedOnly?: boolean`；返回证券行数组。
- 错误码：无；非法组合由调用方避免。

- 接口名：`updateKlineRange(request, onEvent?)`。
- 调用方：IPC `market:kline:update`。
- 请求/响应：请求新增 `universe?`；响应结构不变。
- 错误码：沿用现有可读错误字符串。

### 6.2 外部接口

- API 端点：IPC `market:kline:update`。
- 协议：Electron IPC（`ipcRenderer.invoke`）。
- 鉴权方式：本机进程内，无额外鉴权。
- 幂等/重试策略：按交易日 UPSERT 幂等；不自动重试，用户可重新发起。

## 7. 关键流程

- 正常流程（在市）：页面 `scope=market`、`universe=active` → 校验补默认 → 目标 `is_active=1` → 批量预取 → 逐只更新 → 进度/结果。
- 正常流程（退市）：页面切换到「退市」→ `universe=delisted` → 目标 `is_active=0` → 批量预取/单只回退 → 逐只更新；无数据写 0 条。
- 单只流程：搜索包含退市 → 选中 → `scope=stock` + 代码 → 不按 `is_active` 限制 → 更新并刷新图表（若相同证券）。
- 异常流程：行情库调度器运行中或已有更新进行中 → IPC 拒绝；单只失败继续其余；日期非法直接拒绝。
- 状态机说明：无新增状态；只在页面内部维护范围与选中项。

## 8. 非功能设计

- 性能目标：全市场仍走 50 只/批预取，单只回退；不新增并发池。
- 可靠性：单只失败隔离；退市无数据不算失败；重复更新幂等。
- 可观测性：沿用 `market:kline:update:progress` 的 6 步快照与总体进度；结果展示总数、成功/失败、写入条数。
- 安全设计：IPC 入参白名单校验；不新增外部网络入口。
- 兼容性：`universe` 可选且默认 `active`，旧调用方行为不变。

## 9. 风险与取舍

- 已确认决策：用 `universe` 而非扩展 `scope`；仓储加 `delistedOnly`；单只搜索包含退市；面板监听 prop。
- 待确认问题：无。
- 风险及缓解：
  - 退市股数据源大量为空 → 按 0 条成功处理，页面文案说明。
  - 退市范围耗时长 → 沿用限速与批量预取，不额外优化。
  - 旧调用方未传 `universe` → 校验与服务双重默认。
- 回滚方案：还原类型、校验、服务与面板改动；无数据迁移。

## 10. 与 OpenSpec 工件的对应关系

- proposal 中的范围如何落到本计划：全市场在市/退市选项、单只退市搜索与预填，分别落到 4.3、4.4。
- specs 中的场景由哪些模块/接口实现：
  - `market-kline-update` 的 `universe` 选择、退市无数据、默认在市 → 4.1、4.2、4.3。
  - `market-kline-view` 的面板选项、搜索包含退市、图表选中带入 → 4.4。
- design.md 中的关键决策如何展开：D1→4.1，D2→5/6.1，D3→4.2，D4→4.4，D5→4.3/8。
- tasks.md 中的任务如何对应模块、接口、数据变更：任务组 1 对应类型与仓储，2 对应服务与 IPC，3 对应面板，4 对应测试与验证。
