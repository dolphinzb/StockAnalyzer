# 计划：持仓快照链按受影响区间重放 + 编辑字段收敛

## 1. 背景与目标

- 关联 proposal：`openspec/changes/fix-holding-chain-scoped-replay/proposal.md`
- 业务问题：编辑交易时整链从零重放；编辑器允许改类型/日期，导致记录在链中换位置；脏快照被整链放大。
- 用户场景：改了股票名称，保存后该股票所有记录的持仓成本变空（2026-12-11 邮储银行 27 条 NULL）。
- 成功标准：类型/日期不可改；只改数量、交易价格、持仓成本时只重算该记录及之后；三项都没改则完全不重算；支持手工修正持仓成本并以它为基准递推。
- 不在范围内：`holding_price` 改为读取时推导、手工成本标记的持久化、资金余额链算法调整。

## 2. 现状与约束

- 当前系统行为：`updateTradeRecord()` / `deleteTradeRecord()` 均调用 `rebuildHoldingChain(stockCode)` 从第一条重放到末尾；编辑器允许改类型与日期。
- 现有模块/接口/数据表：`electron/database.ts`、`electron/ipcValidation.ts`（`SCHEMAS.positionUpdateRecord`）、`electron/services/tradeService.ts`（`calcHoldingPrice`）、`src/components/TradeEditor.vue`、`src/types.ts`、`trade_record` 表。
- 技术约束：better-sqlite3 同步 API；编辑/删除已在 `runInTransaction()` 内；IPC 入参统一走 `handleValidated`。
- 合规/安全/性能约束：不新增表与列；单只股票记录量几十到几百条，区间重放耗时可忽略。
- 依赖系统：`calcHoldingPrice()` 的除零与非有限值兜底随本次一并补回（此前修复未合入仓库），区间重放依赖它保证边界安全。

## 3. 总体架构

- 架构风格：保持「写时重算 + 冗余快照」，收敛重放范围并限制可写字段。
- 模块划分：
  - 重放执行器：`rebuildHoldingChain(stockCode, { fromDate?, target? })`
  - 编辑判定与成本覆盖：`updateTradeRecord()`
  - 删除起点：`deleteTradeRecord()`
  - 入参契约：`UpdateTradeInput`、`SCHEMAS.positionUpdateRecord`
  - 编辑界面：`TradeEditor.vue`
- 与现有系统的边界：读取路径（`getPositions()`、`getTradeRecords()`）不变；资金明细与余额链逻辑不变。
- 关键数据流：表单（数量/价格/成本）→ IPC `position:update-record` → 校验 → `updateTradeRecord()` → 字段比对 → 起点 = 该记录 → `rebuildHoldingChain()` → UPDATE 快照 → 同步明细金额 → 重算余额链。
- 关键调用链：`runInTransaction(() => updateTradeRecord(input))`。

## 4. 模块设计

### 4.1 重放执行器 `rebuildHoldingChain`

- 职责：按指定起点重放快照链。
- 输入：`stockCode`；`options.fromDate`（缺省 = 全量）；`options.target`。
- 输出：无返回值，逐条 UPDATE `holding_count` / `holding_price`。
- 依赖：`calcHoldingPrice()`。
- 状态变化：仅起点及之后记录的快照字段。
- 异常处理：记录为空直接返回；起点前一条快照非有限 → warn + 全量重放；`fromDate` 不晚于首条日期 → 等价全量。

### 4.2 编辑 `updateTradeRecord`

- 职责：限制可写字段、判定是否重放、处理成本覆盖。
- 输入：`UpdateTradeInput`（新增可选 `holdingPrice`）。
- 输出：更新后的 `TradeRecord`。
- 依赖：`rebuildHoldingChain()`、`syncLinkedTransferAmounts()`、`recalculateBalancesFrom()`。
- 状态变化：
  - `stock_code` / `stock_name` / `trade_type` / `trade_date` 一律写库中原值（忽略入参）。
  - `trade_price` / `trade_count` 写用户值。
  - `holding_count` 由服务端按数量链计算。
  - `holding_price`：入参存在且与库中值不同 → 用户值；否则按公式。
- 异常处理：行不存在抛错；其余异常由外层事务回滚。

### 4.3 删除 `deleteTradeRecord`

- 职责：删除记录与关联明细后，从被删记录日期起重放。
- 输入：`id`；内部额外读取被删记录的 `trade_date`。
- 状态变化：被删行删除、其日期及之后的快照重算、余额链重算。
- 异常处理：行不存在抛错。

### 4.4 编辑界面 `TradeEditor.vue`

- 职责：编辑态只读展示代码/名称/类型/日期，开放数量/交易价格/持仓成本。
- 输入：`props.record`（含 `holdingPrice` 以回填）。
- 输出：`save` 事件提交 `{ id, stockCode, stockName, tradeType, tradeDate, tradePrice, tradeCount, holdingPrice }`。
- 状态变化：新增态不展示持仓成本（新增由系统计算）。
- 异常处理：成本与价格做正数校验，数量做非零整数校验。

## 5. 数据设计

- 新增/修改表：无。
- 字段说明：`holding_count`（INTEGER，服务端计算）、`holding_price`（REAL，服务端计算或用户显式覆盖）。
- 索引设计：沿用主键；区间定位复用「取该股票全部记录（`trade_date ASC, id ASC`）+ 日期下标查找」的单次查询。
- 数据生命周期：快照随交易变更重写。
- 迁移方案：不需要。

## 6. 接口设计

### 6.1 内部接口

- `rebuildHoldingChain(stockCode: string, options?: { fromDate?: string; target?: Database }): void`
  - 调用方：`updateTradeRecord()`、`deleteTradeRecord()`、测试夹具。
  - 错误：throw，沿用现有消息风格。
- `calculateHoldingPrice` 复用：`calcHoldingPrice(previous, tradeType, price, count, stockCode)`。
- 判定辅助（`updateTradeRecord` 内部）：`resolveEditableFields(original, input)`、`needsHoldingReplay(original, input)`。

### 6.2 外部接口

- IPC `position:update-record`：`{ id, stockCode, stockName, tradeType, tradeDate, tradePrice, tradeCount, holdingPrice? }`。
- `SCHEMAS.positionUpdateRecord`：在 `tradeInputShape` 基础上追加 `holdingPrice: v.optional(v.number('input.holdingPrice', { positive: true }), undefined)`。
- 幂等：重复提交相同值不产生任何快照变更。

## 7. 关键流程

- 正常流程（改成本）：读原行 → 三项比对发现 `holding_price` 不同 → 起点 = 该记录 → 该行写用户成本 → 其后记录按公式从该值递推。
- 正常流程（改数量）：读原行 → `trade_count` 不同 → 起点 = 该记录 → 逐条按新数量重算 `holding_count` / `holding_price` 至末尾。
- 正常流程（无实质修改）：三项相同 → 只 UPDATE 行（名称等按原值写回）→ 跳过重放。
- 异常流程（前缀不可信）：前一条 `holding_price` 为 NULL/±Infinity → warn → 以 `previous = null` 全量重放。
- 异常流程（入参试图改类型/日期）：忽略入参，以库中值保存，记 warn。
- 时序：删除场景先删明细与记录，再按被删记录日期重放。

## 8. 非功能设计

- 性能：单只股票区间重放 < 10ms；prepared statement 复用。
- 可靠性：全部写入在外层事务内，失败整体回滚；重放幂等。
- 可观测性：起点日期、覆盖成本、退化全量、被忽略的字段变更分别记 debug / warn。
- 安全：起点与基准值来自服务端读出的原行，不接受渲染层传入快照字段。
- 兼容性：`UpdateTradeInput` 新增字段为可选，旧调用方不传即保持「按公式计算」行为。

## 9. 风险与取舍

- 已确认决策：可编辑字段白名单为数量/价格/成本；类型与日期不可编辑；重放起点为该记录；成本覆盖用「入参 ≠ 库中值」判定；前缀异常退化全量。
- 待确认问题：手工成本是否需要持久化标记（需加列，本次不做）。
- 风险及缓解：覆盖为一次性，用户误以为长期生效 → 实现注释与 UI 文案说明；字段比对遗漏 → 单元测试双向覆盖。
- 回滚方案：还原函数签名、`updateTradeRecord` 分支与编辑器字段，数据格式无变化。

## 10. 与 OpenSpec 工件的对应关系

- proposal 的范围 → 4.1 区间重放、4.2 字段收敛与成本覆盖、4.3 删除收敛、4.4 编辑器只读与新增输入。
- specs 场景 → 「修改持仓成本」「修改交易价格」「修改数量」「三项均未变化」「尝试修改类型或日期」「起点前一条快照不可信」「编辑器只读」分别由 4.2 / 4.2 / 4.2 / 4.2 / 4.2 / 4.1 / 4.4 实现；删除两场景由 4.3 实现。
- design 决策 → D1 落 4.2 与 4.4，D2 落 4.2 + 4.1，D3 落 4.2，D4 落 4.1，D5 落 4.3，D6 落 6.1。
- tasks → 见 `tasks.md`，按「契约 → 执行器 → 编辑逻辑 → 删除 → 界面 → 测试 → 校验」排序。
