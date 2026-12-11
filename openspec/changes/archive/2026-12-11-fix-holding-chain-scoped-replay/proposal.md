## Why

编辑任何一条历史交易都会触发「该股票全部记录从零重放」，范围远大于实际受影响的部分；同时编辑器允许改交易类型和交易日期，这两项会改变记录在持仓链中的位置与递推分支。结果是：只改名称这类无效编辑也会整链重算，改日期会让链顺序漂移，任何一处脏快照还会被整链放大 —— 2026-12-11 邮储银行正是「只改名称 → 全链重放 → 清仓行 -Infinity 扩散成 27 条 NULL」，持仓成本整段丢失。

## What Changes

- **BREAKING**（行为层面）：交易的**类型（`tradeType`）与日期（`tradeDate`）不可再编辑**，股票代码与名称同样只读。编辑器 MUST 只读展示这四项；主进程 MUST 以数据库中的原值为准并忽略入参中对它们的变更。
- 编辑范围收敛为三项：**数量（`tradeCount`）、交易价格（`tradePrice`）、持仓成本（`holdingPrice`）**。
- 新增持仓成本可手工修改：入参 `holdingPrice` 与库中值不同时，该行 `holding_price` 写用户值（不再按公式重算），并作为后续记录的递推基准；`holding_count` 始终由服务端按数量链计算。
- 重放范围从「该股票全部记录」收敛为「该记录及之后」：起点就是被编辑的记录（日期不可变，链顺序稳定），终点是该股票最后一条记录；三项均未变化时 MUST NOT 重放。
- 区间重放依赖起点前一条的快照。若该快照不可信（NULL / ±Infinity），退化为全量重放，避免异常值继续向下扩散。
- 删除交易的重放同样收敛为「被删记录日期及之后」。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `trade-record-consistency`: 编辑重放由「全量、从零开始」改为「该记录及之后的区间重放」；编辑字段范围收紧为数量 / 交易价格 / 持仓成本，类型与日期变为不可编辑；`holding_price` 允许用户显式覆盖，`holding_count` 仍只由服务端计算；删除交易的重放范围同步收敛。

## Impact

- `electron/database.ts`：`UpdateTradeInput` 增加可选 `holdingPrice`；`rebuildHoldingChain()` 支持指定重放起点；`updateTradeRecord()` 增加字段比对、起点计算与成本覆盖分支；`deleteTradeRecord()` 起点改为被删记录日期。
- `electron/ipcValidation.ts`：`positionUpdateRecord` 的 schema 增加可选 `holdingPrice`（正数）。
- `src/types.ts`、`shared/types/index.ts`：`UpdateTradeInput` 同步增加 `holdingPrice?`。
- `src/components/TradeEditor.vue`：编辑态将代码 / 名称 / 类型 / 日期改为只读展示，新增「持仓成本」输入项。
- 测试：`tests/unit/holdingChainRecalc.test.ts` 增加「仅重复提交原值不重放」「改数量只重算该行及之后」「手工成本覆盖后后续以新基准递推」「类型 / 日期变更被忽略」「前缀快照异常退化全量」用例。
- 数据：无 schema 迁移，不需要修复存量数据。
