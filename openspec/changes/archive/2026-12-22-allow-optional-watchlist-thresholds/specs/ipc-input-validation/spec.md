## MODIFIED Requirements

### Requirement: 校验覆盖指定的通道集合

系统 SHALL 对以下通道接入运行时校验：`config:set`、`position:get-records`、`position:add-record`、`position:update-record`、`position:delete-record`、`get-transfer-records`、`add-transfer-record`、`update-transfer-record`、`delete-transfer-record`、`watchlist:add`、`watchlist:update`、`kline:get-trade-records`、`kline:download-batch`。已有的 K 线周期白名单、日志日期校验与自选股重排集合校验 MUST 继续生效。

`watchlist:add` 的买入/卖出阈值 SHALL 允许缺省或为 `null`，非空时 MUST 通过正数校验；`watchlist:update` MUST 校验入参对象、可选的正数或 `null` 阈值以及可选的布尔 `monitorEnabled`，并保留「显式 `null` 表示清空阈值、字段缺省表示不修改」的语义。主进程 MUST 在写入前按合并后的最终状态校验阈值成对合法性，并在最终监控状态为开启时校验阈值完整合法，失败时返回明确错误且不修改数据。

#### Scenario: 逐个通道传入非法参数
- **WHEN** 上述每个通道分别收到类型错误的入参
- **THEN** 每个通道都返回结构化错误，且业务数据不发生变更

#### Scenario: 自选股新增接受空阈值
- **WHEN** `watchlist:add` 收到仅含合法 `stockCode`、`stockName` 且阈值为 `null` 或省略的入参
- **THEN** 入参校验通过，阈值按空值处理

#### Scenario: 自选股更新拒绝非法类型
- **WHEN** `watchlist:update` 收到阈值或 `monitorEnabled` 类型错误的入参
- **THEN** 主进程返回校验错误且自选股数据不变

#### Scenario: 自选股更新区分清空与缺省
- **WHEN** `watchlist:update` 显式传入 `buyThreshold: null` 与 `sellThreshold: null`
- **THEN** 校验层保留 `null` 语义供写入层清空阈值，不会误当作「未修改」忽略

#### Scenario: 已有白名单仍生效
- **WHEN** `kline:download-batch` 收到非法的 `period`
- **THEN** 仍由周期白名单拒绝，行为与改造前一致
