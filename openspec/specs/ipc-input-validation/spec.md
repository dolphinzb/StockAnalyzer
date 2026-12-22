# ipc-input-validation Specification

## Purpose

本规格定义主进程 IPC 入口的运行时参数校验、统一错误结构、分页参数安全与配置加载兜底，避免渲染进程传入的畸形数据进入业务逻辑或 SQL。
## Requirements
### Requirement: IPC 入口执行运行时参数校验

系统 SHALL 在主进程 `ipcMain.handle` 层对来自渲染进程的入参执行运行时校验，覆盖必填项、数据类型、数值范围、枚举白名单与日期格式；系统 MUST NOT 把 TypeScript 类型声明当作运行时校验。校验失败时系统 MUST 返回结构化错误，MUST NOT 抛出未处理异常或继续执行业务逻辑。

#### Scenario: 数字参数收到字符串
- **WHEN** 某个期望数字的 IPC 参数收到非数字字符串
- **THEN** handler 返回结构化错误且不执行数据库写入或网络请求

#### Scenario: 枚举参数收到白名单外的值
- **WHEN** 交易类型或资金类型收到未定义的值
- **THEN** handler 返回结构化错误，错误信息指明该字段

#### Scenario: 参数合法
- **WHEN** 入参全部通过校验
- **THEN** handler 按原有语义执行并返回原有结果结构

### Requirement: 校验失败使用统一错误结构

系统 SHALL 让所有通道的校验失败返回同一结构（至少包含 `success: false`、错误码、通道名与失败字段名），并在日志中记录通道名与失败字段；日志 MUST NOT 记录原始参数值。

#### Scenario: 不同通道传入非法参数
- **WHEN** 分别向 `config:set` 与 `position:add-record` 传入非法参数
- **THEN** 两者返回相同结构的错误对象，日志中均可定位到通道与字段

#### Scenario: 批量下载参数为空
- **WHEN** `kline:download-batch` 收到 `undefined` 入参
- **THEN** 返回「参数缺失」的结构化错误，不出现 TypeError 被包装成模糊提示

### Requirement: 分页参数安全且 SQL 参数化

系统 SHALL 对 `page` 与 `pageSize` 校验为正整数并限制取值范围；`getTradeRecords()` MUST 以 `?` 占位符把分页值传入 `LIMIT/OFFSET`，系统 MUST NOT 把 IPC 参数拼接进 SQL 文本。超出范围的取值 MUST 被拒绝或被安全地限制到合法范围，MUST NOT 生成非法 SQL。

#### Scenario: pageSize 为负数或非数字
- **WHEN** `position:get-records` 收到 `pageSize = -1` 或字符串
- **THEN** handler 返回结构化错误或把值限制到合法范围，且数据库不抛出 SQL 语法错误

#### Scenario: pageSize 超过上限
- **WHEN** `position:get-records` 收到超大的 `pageSize`
- **THEN** 系统按上限值处理或拒绝，不产生超大结果集

#### Scenario: 正常分页
- **WHEN** `page = 2` 且 `pageSize = 20`
- **THEN** 返回第二页记录，SQL 使用占位符传入 `LIMIT` 与 `OFFSET`

### Requirement: 配置写入校验与加载兜底

`config:set` SHALL 按 `AppConfig` 的结构校验配置对象，非法或字段缺失的配置 MUST 被拒绝且 MUST NOT 落盘；校验通过后，主进程 MUST 按 `api.provider` 派生标准端点并覆写 `api.url`，渲染进程提交的自定义地址 MUST NOT 落盘。因该值不再由用户提供，`api.url` MUST 允许为空字符串（仅作结构兼容，值不参与落盘）。`loadConfig()` SHALL 把库中读出的配置与 `DEFAULT_CONFIG` 合并，并按 `api.provider` 归一化 `api.url`，系统 MUST NOT 因库内坏值在行情轮询等后续流程中崩溃。

校验层 SHALL 只做结构与枚举校验，端点派生 MUST 由配置保存/加载的归一化函数承担，校验层 MUST NOT 引入端点常量或依赖运行时环境。`provider` 三值枚举校验仅作用于 `config:set` 写入入口；库中已存在的非法 provider 由 `loadConfig` 归一化回退 `sina`，两者分属写入与读取，不构成冲突。

#### Scenario: 提交缺少必需字段的配置

- **WHEN** `config:set` 收到缺少必需字段或字段类型错误的对象
- **THEN** 返回校验错误，数据库中的原配置保持不变

#### Scenario: 库中配置 JSON 损坏或字段过旧

- **WHEN** 应用启动并读取到结构不完整的配置
- **THEN** 系统用默认值补齐缺失字段并正常启动

#### Scenario: 自定义地址被 provider 覆盖

- **WHEN** `config:set` 收到结构合法但 `api.url` 与 `api.provider` 不匹配的配置对象
- **THEN** 配置正常保存，但落盘的 `api.url` 等于该 provider 的标准端点

#### Scenario: 提交空 url 仍可保存

- **WHEN** `config:set` 收到 `api.url` 为空字符串、`api.provider` 合法的配置对象
- **THEN** 配置保存成功，落盘值为该 provider 的标准端点

#### Scenario: 非法 provider 被拒绝

- **WHEN** `config:set` 收到 `api.provider` 为 `sina` / `eastmoney` / `tencent` 之外的值
- **THEN** 返回校验错误，原配置不变

#### Scenario: 读取到过期的东方财富端点

- **WHEN** `loadConfig()` 读到 `api.provider` 为 `eastmoney` 且 `api.url` 为旧单只接口地址
- **THEN** 返回的配置中 `api.url` 已被归一化为东方财富批量端点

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

