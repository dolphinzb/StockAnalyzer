## MODIFIED Requirements

### Requirement: 系统维护覆盖沪深北的证券主数据

系统 SHALL 在 `market_data.db` 中维护 `securities` 表，覆盖沪市、深市、北交所全部 A 股普通股（包含已退市股票），以及沪深两市场内基金（ETF、LOF、交易型货币基金、封闭式基金、公募 REITs）。场内基金 MUST 由 `shared/utils/securities.ts` 的 `isFund()` 识别，并按号段映射交易所：`5` 开头映射 `SH`，`15/16/18` 开头映射 `SZ`。系统 MUST NOT 将 B 股、可转债或指数写入该表。

#### Scenario: 在市股票进入证券主表
- **WHEN** 全市场代码同步成功，且数据源返回 `600519`、`000001`、`920000`
- **THEN** `securities` 中存在对应记录，`exchange` 分别为 `SH`、`SZ`、`BJ`

#### Scenario: 已退市股票保留在主表
- **WHEN** 退市补充清单包含已退市股票 `600001`
- **THEN** `securities` 中存在 `600001`，且 `is_active` 为 0、`delist_date` 不为空或标记为未知

#### Scenario: B 股被排除
- **WHEN** 代码发现流程遇到 `900901` 或 `200011`
- **THEN** 系统不将其写入 `securities`

#### Scenario: 场内基金进入证券主表
- **WHEN** 上交所基金名录返回 `588000`，深交所基金名录返回 `159915`
- **THEN** `securities` 中存在两条记录，`exchange` 分别为 `SH` 与 `SZ`，`type` 均为 `FUND`

#### Scenario: A 股判定语义不变
- **WHEN** 系统识别 `510050` 或 `159915`
- **THEN** `inferExchange()` 返回 `null` 且 `isAShareCode()` 为 `false`，只有证券级别识别函数 `inferSecurityExchange()` 返回对应交易所

### Requirement: 证券池由交易所官方名录、退市清单与人工覆盖合并

系统 SHALL 以交易所官方在市名录（含沪深交易所基金名录）、退市清单作为 `securities` 的权威来源，`stock-sdk` 全量代码列表仅用于交叉校验与兜底。系统 MUST 按 `manual > 退市清单 > 交易所官方在市名录（股票与基金） > sdk_active` 的优先级去重，并为每条记录记录 `code_source`。基金名录复用 `sse_name / szse_name` 作为来源值，基金与股票 MUST 通过 `type` 区分；SDK 兜底写为 `sdk_active`，人工覆盖写为 `manual`。本次变更 MUST NOT 新增 `code_source` 枚举值，MUST NOT 重建 `securities` 表。

#### Scenario: 深交所名录按 JSON 分页读取
- **WHEN** 系统请求 `SHOWTYPE=JSON&CATALOGID=1110&TABKEY=tab1&PAGENO=n` 的深交所股票名录接口
- **THEN** 系统从响应 `json[0].data` 读取股票列表并写入 `securities`，`code_source` 为 `szse_name`

#### Scenario: 深交所基金名录按 JSON 分页读取
- **WHEN** 系统请求 `SHOWTYPE=JSON&CATALOGID=1956&TABKEY=tab1&PAGENO=n` 的深交所基金名录接口
- **THEN** 系统从响应数据行读取 `sys_key` 作为代码、`jjywjc` 作为名称、`ssrq` 作为上市日期，写入 `securities` 且 `code_source` 为 `szse_name`、`type` 为 `FUND`

#### Scenario: 上交所基金名录按官方接口读取
- **WHEN** 系统带上交所 `Referer` 请求 `commonSoaQuery.do` 的 `FUND_LIST` 接口并得到 `result` 行
- **THEN** 系统以 `fundCode` 作为代码、`fundAbbr` 作为名称，按 `pageHelp` 分页读取全部行，写入 `securities` 且 `code_source` 为 `sse_name`、`type` 为 `FUND`

#### Scenario: 在市名录与退市清单合并
- **WHEN** 交易所在市名录包含 `600519`，上交所退市清单包含 `600001`
- **THEN** 两条记录都写入 `securities`，`code_source` 分别为 `sse_name` 与 `sse_delist`

#### Scenario: SDK 列表作为兜底
- **WHEN** 交易所官方名录获取失败但 `stock-sdk.getAShareCodeList` 返回代码
- **THEN** 系统可使用 SDK 代码兜底建立记录，`code_source` 为 `sdk_active`，且不得从 SDK 推断 `list_date`；SDK 返回场内基金代码时同样允许入池

#### Scenario: 北交所退市人工补录
- **WHEN** 北交所退市股票只能通过人工清单获得
- **THEN** 系统写入 `is_active = 0` 的证券记录，`code_source` 为 `manual`

### Requirement: 证券状态与日期字段可追踪

系统 SHALL 为每只证券维护 `exchange`、`name`、`type`、`list_date`、`delist_date`、`is_active`、`code_source`、`fetched_at` 与 `updated_at`。`type` MUST 为 `STOCK` 或 `FUND`，且 MUST 由 `isFund(code)` 推导，不得由各来源自行填写。当 `list_date` 或 `delist_date` 无法从数据源获得时，系统 MUST 将其写为空值，MUST NOT 编造日期。

#### Scenario: 新上市证券状态
- **WHEN** 发现一只新上市证券且尚无退市日期
- **THEN** 系统写入 `is_active = 1`，`delist_date` 为空

#### Scenario: 退市证券状态
- **WHEN** 退市清单标识某证券已终止上市
- **THEN** 系统写入 `is_active = 0`，并把退市日期写入 `delist_date`

#### Scenario: 基金类型写入
- **WHEN** 证券代码为 `588000` 或 `159915`
- **THEN** `securities.type` 为 `FUND`，且该类型不因重复同步被改写为 `STOCK`

#### Scenario: 基金日期缺失时留空
- **WHEN** 基金名录未提供上市日期，且其它来源也无法确认
- **THEN** `list_date` 保持空值，系统不从 K 线最早交易日推断

## ADDED Requirements

### Requirement: 场内基金名称与上市日期按基金字段映射填充

系统 SHALL 从交易所基金名录读取基金名称与上市日期：上交所取 `fundAbbr`（名称）与名录提供的上市日期字段，深交所取 `jjywjc`（名称）与 `ssrq`（上市日期）。系统 SHALL 对基金继续沿用 SDK 批量行情名称兜底与东财 F10 上市日期兜底，MUST NOT 从 K 线最早交易日推断 `list_date`。

#### Scenario: 上交所基金字段映射
- **WHEN** 上交所基金名录返回 `fundCode = 588000`、`fundAbbr = 科创50ETF华夏`
- **THEN** 系统写入 `code = 588000`、`name = 科创50ETF华夏`、`exchange = SH`、`type = FUND`

#### Scenario: 深交所基金字段映射
- **WHEN** 深交所基金名录返回 `sys_key = 159915`、`jjywjc = 创业板ETF`、`ssrq = 2011-09-20`
- **THEN** 系统写入 `code = 159915`、`name = 创业板ETF`、`list_date = 2011-09-20`、`exchange = SZ`、`type = FUND`

#### Scenario: 基金来源复用交易所官方名录值
- **WHEN** 上交所或深交所基金名录返回一条基金记录
- **THEN** `securities.code_source` 为 `sse_name` 或 `szse_name`，`type` 为 `FUND`，系统不写入 `sse_fund` / `szse_fund`

#### Scenario: 基金名称兜底使用带市场前缀代码
- **WHEN** 基金 `588000` 需要 SDK 名称兜底
- **THEN** 传给 `stock-sdk.getAllQuotesByCodes()` 的代码为 `sh588000`，返回名称剥离前缀后按 `588000` 匹配
