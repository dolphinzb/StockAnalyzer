## ADDED Requirements

### Requirement: 证券类型筛选

系统 SHALL 支持名录查询入参 `type` 取 `ALL`、`STOCK`、`FUND`，缺省 `ALL` 表示不限制；`STOCK` 仅返回 `securities.type = 'STOCK'` 的记录，`FUND` 仅返回 `type = 'FUND'` 的记录。类型条件 MUST 与关键字、交易所、在市状态条件按 AND 组合，`total` MUST 反映组合后的记录数。取值为三种之外时系统 MUST 返回 `INVALID_INPUT` 校验错误，MUST NOT 执行数据库查询。

#### Scenario: 仅筛选基金
- **WHEN** `type = "FUND"` 且 `status = "active"`
- **THEN** 返回的每条记录 `type` 均为 `FUND`，`total` 等于在市基金总数

#### Scenario: 仅筛选股票
- **WHEN** `type = "STOCK"`
- **THEN** 返回的每条记录 `type` 均为 `STOCK`，结果不包含任何基金记录

#### Scenario: 类型与其它条件组合
- **WHEN** `type = "FUND"`、`exchange = "SH"`、`status = "active"` 且带关键字
- **THEN** 结果同时满足沪市、在市、类型为基金与关键字匹配，`total` 与结果一致

#### Scenario: 缺省不限制类型
- **WHEN** 调用方不传 `type`
- **THEN** 系统按 `ALL` 处理，返回结果与未引入该参数时一致

#### Scenario: 非法类型被拒绝
- **WHEN** 调用方传入 `type = "BOND"`
- **THEN** 系统返回 `INVALID_INPUT` 校验错误，不执行数据库查询
