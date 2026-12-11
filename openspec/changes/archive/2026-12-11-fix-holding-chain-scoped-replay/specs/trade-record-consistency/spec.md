## MODIFIED Requirements

### Requirement: 编辑交易记录后重放持仓快照链

用户 SHALL 只能编辑交易的 `tradeCount`（数量）、`tradePrice`（交易价格）、`holdingPrice`（持仓成本）三项；`stockCode`、`stockName`、`tradeType`、`tradeDate` MUST NOT 可编辑，渲染层 MUST 以只读方式展示，主进程 MUST 以数据库中的原值为准并忽略入参中对这四项的变更。

上述三项中至少一项发生变化时，系统 SHALL 以被编辑的记录为起点，按 `trade_date ASC, id ASC` 顺序递推至该股票的最后一条记录；三项均未变化时 MUST NOT 触发重放，起点之前的记录 MUST 保持不变。若起点前一条记录的快照不可信（`holding_count` / `holding_price` 为 NULL 或非有限值），系统 SHALL 退化为该股票全量重放。

`holding_count` MUST 始终由服务端按「前一条 `holding_count` + 本次 `tradeCount`」计算。`holding_price` 在入参显式给出且与库中值不同时 MUST 按用户值写入该行（该行不再按公式重算），否则 MUST 由 `calcHoldingPrice()` 计算；起点之后的记录 MUST 从该行快照继续递推。

#### Scenario: 修改持仓成本

- **WHEN** 用户把某笔记录的持仓成本从 5.20 改为 5.00 并保存
- **THEN** 该行 `holding_price` 写入 5.00，该行之后的记录以 5.00 为基准重新递推，该行之前的记录保持不变

#### Scenario: 修改交易价格

- **WHEN** 用户修改某笔买入的交易价格
- **THEN** 该笔及其之后记录的 `holding_price` 按新价格与公式递推重算，`holding_count` 不变，该笔之前的记录保持不变

#### Scenario: 修改数量

- **WHEN** 用户把某笔买入的数量从 100 改为 200
- **THEN** 该笔及其之后记录的 `holding_count` 与 `holding_price` 全部按新数量重算，该笔之前的记录保持不变

#### Scenario: 三项均未变化

- **WHEN** 提交的 `tradeCount` / `tradePrice` / `holdingPrice` 与库中值完全相同
- **THEN** 系统不重放快照链，任何记录的 `holding_count` / `holding_price` 都不被改写

#### Scenario: 尝试修改交易类型或日期

- **WHEN** 入参中的 `tradeType` 或 `tradeDate` 与库中值不同
- **THEN** 主进程以库中原值为准保存，交易类型与日期保持原值，记录在持仓链中的位置不变

#### Scenario: 起点前一条快照不可信

- **WHEN** 被编辑记录的前一条记录 `holding_price` 为 NULL 或 ±Infinity
- **THEN** 系统对该股票执行一次全量重放，不把异常值当作基准继续向下递推

#### Scenario: 编辑器不再提交代码与名称变更

- **WHEN** 编辑器以编辑态打开某条交易
- **THEN** 股票代码、股票名称、交易类型、交易日期均只读展示，表单只允许修改数量、交易价格、持仓成本

### Requirement: 删除交易记录后重放持仓链与资金余额链

系统 SHALL 在删除交易记录及其关联资金明细后，从被删记录的 `trade_date` 起（含同日期记录）重放该股票的持仓快照链，并 MUST 重算 `transfer_records.account_balance` 余额链；系统 MUST NOT 留下基于被删除记录计算出的持仓数量、成本价或账户余额，MUST NOT 无谓重算被删记录之前的记录。

#### Scenario: 删除中间一笔交易

- **WHEN** 用户删除某股票历史中的一笔交易且该笔有关联资金明细
- **THEN** 被删记录日期及之后记录的 `holding_count` / `holding_price` 按剩余交易重算，被删记录之前的记录保持不变，之后所有资金明细的 `account_balance` 重新递推

#### Scenario: 删除最后一笔交易

- **WHEN** 用户删除该股票当前周期的最后一笔交易
- **THEN** 持仓快照回到该笔之前的状态，资金余额链不含被删明细的影响
