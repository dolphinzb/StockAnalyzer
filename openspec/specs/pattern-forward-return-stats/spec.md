# pattern-forward-return-stats Specification

## Purpose
TBD - created by archiving change add-pattern-similarity-analysis. Update Purpose after archive.
## Requirements
### Requirement: 统计命中片段在多个未来周期上的后续行情

系统 SHALL 对每个命中片段统计其形态窗口结束之后若干交易日（`horizons`，默认 `[1, 3, 5, 10, 20]`）的累计收益。收益 MUST 基于前复权收盘价计算，周期 MUST 按 K 线根数前进（而非日历日）。

#### Scenario: 按交易日而非日历日前进
- **WHEN** 某命中片段结束后的第 5 个交易日跨越了 9 个日历日（含周末与节假日）
- **THEN** `horizon = 5` 的收益取第 5 根 K 线的收盘价与该片段末根收盘价之比减一

#### Scenario: 周期收益与复权口径一致
- **WHEN** 命中片段之后的区间包含除权除息日
- **THEN** 收益按前复权收盘价计算，不出现因除权造成的虚假跌幅

### Requirement: 每个周期输出完整分布而非单一均值

系统 SHALL 对每个周期输出：样本数、均值、中位数、胜率（收益大于零的样本占比）、`p10`/`p25`/`p75`/`p90` 分位数。收益分布右偏时，中位数 MUST 与均值一并展示，系统 SHALL NOT 只输出均值。

#### Scenario: 分布指标齐全
- **WHEN** 某周期有 60 个有效样本
- **THEN** 该周期的统计结果包含 `sampleSize = 60`、`mean`、`median`、`winRate`、`p10`、`p25`、`p75`、`p90`

#### Scenario: 分位数单调
- **WHEN** 任一周期返回分位数
- **THEN** 满足 `p10 <= p25 <= median <= p75 <= p90`

### Requirement: 统计路径风险指标与偏移出现时点

系统 SHALL 对每个命中片段统计其在统计窗口内相对片段末根收盘价的最大有利偏移（MFE）、最大不利偏移（MAE），以及二者出现于第几根 K 线。统计窗口 SHALL 取该片段可用的最大 horizon。

#### Scenario: 先跌后涨的样本同时有大 MAE 与正收益
- **WHEN** 某片段之后先下跌 8% 再上涨 12%
- **THEN** 该样本的 `mae` 至少达到 -8%，`mfe` 至少达到 +12%
- **AND** `maeDay` 早于 `mfeDay`

### Requirement: 以基线胜率作为"上涨概率是否更大"的参照

系统 SHALL 对每个周期同时给出命中样本胜率、基线胜率，以及二者之差（命中胜率 − 基线胜率），使"该形态出现后上涨占比是否高于任意窗口"可以直接判断。系统 MUST NOT 只给出命中样本胜率而不给参照。基线不可用时，胜率差 MUST 为 `null`，且系统 MUST NOT 用 0 或命中胜率本身代替。

系统 SHALL NOT 计算或输出超额收益、市场基准或任何"跑赢市场"类指标；结果与页面 MUST NOT 出现 `benchmark` / `excess` 字段或等价文案。

#### Scenario: 胜率差可直读
- **WHEN** 某周期命中样本胜率为 58%，同口径基线胜率为 51%
- **THEN** 该周期输出 `winRateDelta = 0.07`，并在结果中同时带出两个胜率原值

#### Scenario: 基线不可用时不伪造参照
- **WHEN** 基线样本不足（`baseline.available = false`）
- **THEN** `winRateDelta = null`，页面不展示胜率差
- **AND** 结果中不出现用绝对收益替代"胜率差"的字段

#### Scenario: 不输出超额与基准
- **WHEN** 任意检索完成
- **THEN** 结果中不含 `excessMean`、`excessReturns`、`benchmarks` 字段
- **AND** 页面不出现"超额收益""跑赢市场""等权基准"等文案

### Requirement: 同行业与非同行业的胜率对照

系统 SHALL 把最终命中集按 `industryPeer` 分为「同行业」与「非同行业」两组，并在每个 horizon 上分别输出：样本数、胜率，以及该胜率的 Wilson 95% 置信区间（`ciLower` / `ciUpper`）。同时输出两组胜率之差 `winRateDelta = 同行业胜率 − 非同行业胜率`。

任一组样本数 < 10 时，该组的胜率与区间 MUST 为 `null` 并标记该组样本不足；只要有一组不足，`winRateDelta` MUST 为 `null`。系统 MUST NOT 输出 p 值，也 MUST NOT 使用"显著 / 不显著"一类措辞。

系统 MUST 在结果中披露口径限制：命中样本之间存在相关性（同一标的的多个窗口、同行业标的共享行业与板块冲击），Wilson 区间是**描述性统计**，不是独立样本检验结论；要使差异更可信，应结合样本数与区间重叠程度判断，而不是寻找一个阈值。

#### Scenario: 两组胜率与区间
- **WHEN** 同行业组 142 条中 74 条上涨，非同行业组 12 377 条中 6 127 条上涨
- **THEN** 输出两组的 `sampleSize` / `winRate` / `ciLower` / `ciUpper`
- **AND** 输出 `winRateDelta` 为两组胜率之差

#### Scenario: 任一组样本不足
- **WHEN** 同行业组只有 6 条命中（< 10）
- **THEN** 该组 `winRate`、`ciLower`、`ciUpper` 均为 `null`，并标记该组样本不足
- **AND** `winRateDelta = null`

#### Scenario: 区间包含对照结论
- **WHEN** 同行业组胜率 52.1%（区间 44.0%~60.0%）、非同行业组 49.5%
- **THEN** 结果给出两个区间，且不因区间重叠而输出"无差异/有差异"的判断
- **AND** 结果中不含 p 值

#### Scenario: 不宣称显著性
- **WHEN** 输出行业对照
- **THEN** 结果与页面文案中不出现"显著""p 值""置信水平"等检验性表述，只出现"区间为描述性统计"的提示

### Requirement: 提供全体合法窗口的后续收益基线作为对照

系统 SHALL 统计候选池中全体合法窗口（而非仅命中样本）的后续收益分布，作为"不挑形态、随便取一段窗口"的对照基线。基线样本口径 MUST 与命中样本一致：相同 `scope`、相同 `windowLength`、相同 `asOfDate` 截止、排除与当前窗口重叠；窗口合法性沿用与候选窗口相同的约束。基线 SHALL 按 `trend` 维度额外分档。

为控制内存占用与保证可复现，基线采样 MUST 采用确定性规则（按标的代码派生的固定步长等距抽取，每只标的有上限），MUST NOT 使用随机数；相同请求参数 MUST 产出完全相同的基线样本集。

系统 SHALL 为每个周期、每个基线桶输出：基线样本数、基线中位数、基线胜率，以及**基线经验百分位**（命中样本中位数落在基线分布中的百分位，取值 0~100）。系统 SHALL NOT 输出 p 值或其他显著性检验结论。

#### Scenario: 基线口径与命中样本一致
- **WHEN** 请求 `scope = 'stock'`、`windowLength = 20`
- **THEN** 基线只由该标的的 20 根合法窗口构成，不混入其他标的的窗口

#### Scenario: 同参数结果可复现
- **WHEN** 用户以完全相同的参数连续执行两次检索
- **THEN** 两次返回的基线样本数与各周期分布指标完全一致

#### Scenario: 基线百分位可直读
- **WHEN** 命中样本在 `horizon = 5` 的中位数为 1.8%，基线分布中位数为 0.4%，且 1.8% 落在基线分布的 82 分位
- **THEN** 该周期输出 `baselineMedian = 0.004`、`medianDelta = 0.014`、`baselinePercentile = 82`

#### Scenario: 基线样本不足时标记不可用
- **WHEN** 基线有效样本仅 60 个（低于 100）
- **THEN** `baseline.available = false`
- **AND** 结果中不展示基线百分位与差值

#### Scenario: 不只给显著性结论
- **WHEN** 结果返回基线对照
- **THEN** 结果中不含 p 值字段

### Requirement: 按趋势、波动率、量能与市场环境对样本分层统计

系统 SHALL 对命中样本按以下维度分档并分别统计：前置趋势（`up` / `down` / `flat`，由窗口之前的 MA20 斜率与 60 日累计涨幅判定）、波动率（`low` / `mid` / `high`，由窗口内日收益标准差分档）、量能（缩量 / 平量 / 放量，由窗口均量与前 60 日均量之比判定）、市场环境（同期**候选池等权累计收益** 20 日为正/为负；该序列仅用于分档，MUST NOT 用作超额基准）。这些条件 MUST NOT 进入相似度打分，只能作为分层维度。

市场环境的等权日收益 SHALL 由检索过程自身的逐股扫描累计得出（每个交易日对候选池内当日有行情的标的取涨跌幅算术平均），MUST NOT 为此单独发起全表查询。

#### Scenario: 分层输出独立统计
- **WHEN** 命中样本中有 41 个前置趋势为 `up`、18 个为 `down`
- **THEN** 结果中 `byCondition` 的 `trend` 维度下存在 `up` 与 `down` 两个桶
- **AND** 每个桶各自包含完整的周期统计

#### Scenario: 同一候选在不同分档下的相似度不变
- **WHEN** 某候选因趋势分档不同被归入不同桶
- **THEN** 其 `score` 与 `shapeSimilarity` 不因分档而改变

### Requirement: 样本不足时不给结论

系统 SHALL 以 10 为最小样本门槛。当某周期或某分档桶的有效样本数少于 10 时，系统 MUST 只输出样本数与样本明细，MUST NOT 输出胜率、均值等结论性指标，并 MUST 在结果中给出"样本不足"的标记。

#### Scenario: 总体样本不足
- **WHEN** 全部命中样本仅 7 个
- **THEN** 所有周期的胜率与均值不输出（或为 `null`），结果标记 `insufficientSample = true`

#### Scenario: 分档桶样本不足
- **WHEN** `trend = down` 桶只有 4 个样本
- **THEN** 该桶只展示样本数 4 与命中明细，不展示胜率与均值

### Requirement: 样本口径必须显式披露

系统 SHALL 在统计结果中同时给出命中样本数与去重后有效样本数，并 SHALL 记录所用参数（窗口长度、相似度门槛、`scope`、`asOfDate`、`rangeStart`、`horizons`），使结果可复现。

#### Scenario: 参数回显
- **WHEN** 用户以窗口 20、门槛 0.9、`scope = 'market'` 发起检索
- **THEN** 统计结果中回显这三个参数与 `asOfDate`

#### Scenario: 去重前后样本数同时可见
- **WHEN** 去重前候选 40 个、去重后 23 个
- **THEN** 结果中命中样本数为 40、有效样本数为 23

