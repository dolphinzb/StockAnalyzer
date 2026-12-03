## MODIFIED Requirements

### Requirement: ETF 识别与逻辑复用

系统 SHALL 通过代码前缀识别 ETF/场内基金（沪市 `5` 开头，覆盖 `50/51/52/53/55/56/58` 及 `508` REITs；深市 `15/16/18`），且该识别逻辑 SHALL 作为单一来源 `shared/utils/securities.ts` 的 `isFund`，供交易费用计算、价格展示精度、K 线下载与全市场证券池复用。系统 MUST NOT 在其它位置另立号段规则。

#### Scenario: 基金代码识别为 true
- **WHEN** 股票代码为 `510300` / `588000` / `563000` / `159915` / `184xxx`
- **THEN** `isFund` 返回 `true`（识别为场内基金）

#### Scenario: 沪市新增号段同样识别为基金
- **WHEN** 股票代码为 `530000`（科创宽基 ETF）或 `551000`（债券/货币 ETF）
- **THEN** `isFund` 返回 `true`，且该代码在交易费用、价格显示精度、K 线下载与证券池入池上与 `510300` 口径一致

#### Scenario: 股票与 B 股代码识别为 false
- **WHEN** 股票代码为 `600519` / `000001` / `300750` / `900901` / `200011`
- **THEN** `isFund` 返回 `false`（沿股票费用规则处理）

#### Scenario: 新增沪市号段的费用口径
- **WHEN** 对 `530000` 发生买入或卖出
- **THEN** 仅按 `TRADE_FEE_RATE` 计佣金且不受最低 5 元下限约束，免过户费与印花税，与既有 ETF 一致
