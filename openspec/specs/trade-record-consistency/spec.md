# trade-record-consistency Specification

## Purpose

本规格定义交易记录与资金明细的一致性边界：批次提交与统一落盘、失败整体回滚，以及编辑/删除历史交易后的持仓快照链重放与资金余额链重算。

## Requirements

### Requirement: 交易记录与资金明细以同一批次提交并落盘

系统 SHALL 把「新增交易记录 → 同步资金明细 → 重算资金余额链」作为一个批次，在批次成功提交后 MUST 调用一次 `saveDatabase()`；批次内 MUST NOT 提前落盘。磁盘数据库文件 MUST 包含该批次的全部写入，MUST NOT 出现只有 `trade_record` 而缺少对应 `transfer_records` 的状态。

#### Scenario: 新增一笔买入
- **WHEN** 用户新增一笔买入交易且资金明细同步成功
- **THEN** 磁盘数据库中同时存在该 `trade_record` 与关联的 `STOCK_BUY` 明细，且仅发生一次全库落盘

#### Scenario: 批次提交前读取磁盘
- **WHEN** 批次尚未提交时读取磁盘数据库文件
- **THEN** 文件中不包含该批次的任何中间态写入

### Requirement: 批次失败时整体回滚且不要求手工补录

系统 SHALL 用事务包裹新增交易的批次；任一步失败时系统 MUST 回滚全部写入、向上返回明确错误，MUST NOT 保留「交易记录已保存但资金明细缺失」的半态，MUST NOT 以 `fundSyncSuccess=false` 加「请手动补录」提示作为失败处理方式。

#### Scenario: 资金明细插入失败
- **WHEN** 新增交易过程中资金明细写入抛出异常
- **THEN** 事务回滚，`trade_record` 与 `transfer_records` 均无该批次记录，界面提示保存失败且可重试

#### Scenario: 批次成功
- **WHEN** 批次全部步骤成功
- **THEN** 返回成功结果，不出现资金同步失败的告警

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

### Requirement: 编辑金额相关字段时同步资金明细

当交易的价格、数量或类型被编辑时，系统 SHALL 用现有费用计算函数同步更新关联 `STOCK_BUY` / `STOCK_SELL` 明细的金额与日期，并 MUST 重算资金余额链；系统 MUST NOT 因编辑而新建重复的关联明细，MUST NOT 留下金额与交易不一致的明细。

#### Scenario: 修改买入数量
- **WHEN** 用户把某笔买入的数量从 100 改为 200
- **THEN** 关联 `STOCK_BUY` 明细金额按新数量重算，后续 `account_balance` 全部重算，明细条数不变

#### Scenario: 交易没有关联资金明细
- **WHEN** 被编辑的交易不存在 `trade_record_id` 关联的资金明细
- **THEN** 系统只重放持仓快照链，不新建明细记录
