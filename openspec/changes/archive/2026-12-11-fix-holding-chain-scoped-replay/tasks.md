## 1. 入参契约

- [x] 1.1 `electron/database.ts` 的 `UpdateTradeInput` 增加可选 `holdingPrice?: number`
- [x] 1.2 `src/types.ts` 的 `UpdateTradeInput` 同步增加 `holdingPrice?: number`（`shared/types/index.ts` 的 `PositionAPI.updateTradeRecord` 入参为 `any`，无需改动）
- [x] 1.3 `electron/ipcValidation.ts` 的 `SCHEMAS.positionUpdateRecord` 追加 `holdingPrice`（可选、正数）

## 2. 重放执行器

- [x] 2.1 `rebuildHoldingChain` 签名改为 `(stockCode, options?: { fromDate?: string; holdingPriceOverride?: { id, holdingPrice }; target?: Database })`，未传 `fromDate` 时保持全量重放
- [x] 2.2 实现起点定位：在已按 `trade_date ASC, id ASC` 取出的记录中，找到首条 `trade_date >= fromDate` 的记录作为起点，其前一条作为 `previous`
- [x] 2.3 实现前缀校验：起点前一条 `holding_count` / `holding_price` 为 NULL 或非有限值时，记 warn 并退化为全量重放
- [x] 2.4 更新仓库内既有调用点（`updateTradeRecord`、`deleteTradeRecord`、测试夹具）到新签名
- [x] 2.5 补回 `calcHoldingPrice()` 的除零与非有限值兜底（清仓归零、前序快照兜底）——此前修复未合入仓库

## 3. 编辑逻辑

- [x] 3.1 `updateTradeRecord` 读取原行时一并取出 `stock_code` / `stock_name` / `trade_type` / `trade_date` / `trade_price` / `trade_count` / `holding_price`
- [x] 3.2 写回时 `stock_code` / `stock_name` / `trade_type` / `trade_date` 一律使用库中原值，忽略入参变更，并对被忽略的变更记 warn
- [x] 3.3 实现判定：`trade_price` / `trade_count` / `holding_price` 三项均未变化时跳过重放
- [x] 3.4 实现成本覆盖分支：入参 `holdingPrice` 存在且与库中值不同时，该行写用户值并跳过该行的公式计算，随后以其作为后续递推基准
- [x] 3.5 需要重放时以被编辑记录的 `trade_date` 为起点调用 `rebuildHoldingChain`
- [x] 3.6 确认资金明细金额同步与余额链重算的既有逻辑不受影响（改用 `effective` 入参，日期/类型不可变后起点逻辑更简单）

## 4. 删除路径

- [x] 4.1 `deleteTradeRecord` 读取被删记录的 `trade_date`，重放起点改为该日期
- [x] 4.2 确认删除后余额链重算起点仍取关联明细最早日期（`earliestLinkedDate`）

## 5. 编辑界面

- [x] 5.1 `src/components/TradeEditor.vue` 编辑态把股票代码、股票名称、交易类型、交易日期改为只读展示（`.readonly-value`）
- [x] 5.2 编辑态新增「持仓成本」输入项并回填 `record.holdingPrice`，新增态不展示该项
- [x] 5.3 提交参数带上 `holdingPrice`；成本与价格做正数校验，数量沿用原有校验

## 6. 测试

- [x] 6.1 适配 `tests/unit/holdingChainRecalc.test.ts` 既有用例到新签名与新入参
- [x] 6.2 新增用例：三项均未变化时重复提交，所有记录快照保持不变
- [x] 6.3 新增用例：改中间一笔数量，只影响该笔及其之后，之前的记录保持不变
- [x] 6.4 新增用例：手工修改持仓成本后，该行写用户值且其后记录以新基准递推
- [x] 6.5 新增用例：入参试图修改交易类型或日期时，入库值仍为原值、链位置不变
- [x] 6.6 新增用例：起点前一条快照为 `-Infinity` 时退化为全量重放，最终清仓行归零、后续为有限值

## 7. 校验

- [x] 7.1 运行 `vitest run` 相关测试文件并全部通过（全量 98 个文件 / 843 个用例通过）
- [x] 7.2 运行 `vue-tsc --noEmit` 无报错
- [x] 7.3 运行 `openspec validate fix-holding-chain-scoped-replay` 通过
