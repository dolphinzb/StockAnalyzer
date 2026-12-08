# pattern-similarity-search Specification

## Purpose
TBD - created by archiving change add-pattern-similarity-analysis. Update Purpose after archive.
## Requirements
### Requirement: 形态窗口以复权收盘价按首日归一化表示

系统 SHALL 把"最近一段时间 K 线形态"表示为一个长度为 `windowLength` 的归一化序列，取值 `r_i = close_i / close_0`，其中 `close` 为前复权收盘价且 `close_0` 为窗口第一根 K 线的收盘价。系统 SHALL NOT 直接用绝对价格作为相似度计算的输入。系统 MUST NOT 使用不复权序列参与检索。

#### Scenario: 窗口归一化与复权口径
- **WHEN** 用户以 20 根窗口发起检索，当前窗口的复权收盘价为 `[10.0, 10.5, 10.2, ...]`
- **THEN** 参与计算的序列首项恒为 `1.0`，其余项为各收盘价除以 `10.0`
- **AND** 若该股前复权因子缺失导致复权序列为空，该股 MUST NOT 进入候选池

#### Scenario: 不复权数据被拒绝
- **WHEN** 请求中的复权口径为不复权（`none`）
- **THEN** 请求被拒绝并返回可读错误，不返回任何命中结果

### Requirement: 相似度由形状相关性与幅度、波动率偏差共同决定

系统 SHALL 按以下语义计算相似度：形状项为当前窗口与候选窗口归一化序列的 Pearson 相关系数，幅度项为两窗口累计涨幅的相对差，波动率项为两窗口日收益标准差的相对差；最终 `score` 为三者的加权组合且必须落在 `[0, 1]` 区间。系统 SHALL 以形状项作为硬门槛：形状项低于请求的 `minShapeSimilarity` 的候选 MUST NOT 出现在结果中。

#### Scenario: 形状门槛优先于综合分
- **WHEN** 某候选的幅度与波动率与当前窗口几乎一致，但形状相关系数为 `0.2`，且请求的 `minShapeSimilarity` 为 `0.6`
- **THEN** 该候选不出现在命中列表
- **AND** 它也不参与后续统计的样本

#### Scenario: 分数有界
- **WHEN** 任一候选通过门槛并进入结果
- **THEN** 其 `score`、`shapeSimilarity` 均落在 `[0, 1]`（`shapeSimilarity` 为负时按 `0` 计入组合分）

### Requirement: 候选窗口必须满足合法性与无前视约束

系统 SHALL 只把同时满足以下条件的窗口纳入候选：窗口内 K 线根数等于 `windowLength`；窗口右端之后至少存在 `max(horizons)` 根 K 线；窗口与当前形态窗口在时间上不重叠；窗口首尾日历跨度不超过 `windowLength × 3`；候选标的在窗口之前已有至少 `windowLength + max(horizons)` 根 K 线。当前形态窗口的右端 MUST 等于 `asOfDate`，其后的 K 线 MUST NOT 参与当前形态计算。

#### Scenario: 后续行情不完整的历史窗口被排除
- **WHEN** 数据末端为 2026-12-04，horizons 包含 20，某候选窗口结束于 2026-11-20（此后仅 9 根 K 线）
- **THEN** 该窗口不出现在候选中

#### Scenario: 当前窗口与自身历史重叠被排除
- **WHEN** 某候选窗口的日期区间与当前形态窗口存在任意重叠
- **THEN** 该候选被排除

#### Scenario: 长期停牌窗口被排除
- **WHEN** 某 20 根窗口的首尾日历跨度超过 60 天
- **THEN** 该窗口不被视为合法候选

#### Scenario: 当前形态以 asOfDate 为硬截断
- **WHEN** 请求指定 `asOfDate = 2026-11-30`，而库中该股最新交易日为 2026-12-04
- **THEN** 当前形态窗口的最后一根 K 线为 2026-11-30
- **AND** 2026-12-01 及之后的 K 线不参与当前形态计算

### Requirement: 时间重叠的命中样本必须去重

系统 SHALL 按 `score` 降序贪心选择命中样本；当某候选与任一已选命中的时间重叠比例超过 50% 时，该候选 MUST 被丢弃。系统 SHALL 在结果中同时给出"命中样本数"与"去重后有效样本数"。

#### Scenario: 相邻窗口只保留一个
- **WHEN** 三个相邻候选窗口分别起始于同一段行情的第 1、5、10 根 K 线，均通过形状门槛且相似度依次递减
- **THEN** 仅相似度最高的那个进入命中结果
- **AND** 另外两个不参与后续统计

### Requirement: 检索范围支持本股历史与全市场

系统 SHALL 支持 `scope = 'stock'` 与 `scope = 'market'` 两种检索范围，默认 `market`。`stock` 范围下候选池 MUST 只包含当前标的自身的历史窗口；`market` 范围下候选池 SHALL 覆盖行情库中符合数据口径的全部标的。两种范围 MUST 使用同一套表示、度量与约束规则。

#### Scenario: 本股范围只返回自身的片段
- **WHEN** 用户以 `scope = 'stock'` 检索 600519
- **THEN** 所有命中样本的 `stockCode` 均为 600519

#### Scenario: 全市场范围覆盖其他标的
- **WHEN** 用户以 `scope = 'market'` 检索 600519
- **THEN** 命中结果中可出现 `stockCode` 不等于 600519 的样本

#### Scenario: 两种范围共享同一套合法性规则
- **WHEN** 同一请求分别在 `stock` 与 `market` 下执行
- **THEN** 落在两者候选池交集内的候选，其 `score` 完全一致

### Requirement: 候选池只排除场内基金与北交所，不按 ST 过滤

系统 SHALL 按以下口径构建 `scope = 'market'` 的候选池：排除场内基金（`isFund` 为真 / `type = 'FUND'`）、排除北交所（`exchange = 'BJ'`）；`is_active = 0` 的退市标的 SHALL 保留。

系统 **SHALL NOT 按名称或 ST 状态过滤候选标的**。理由：库内只有当前名称、没有历史 ST 状态表，按当前名称过滤会同时犯两种错误——把"当前 ST 标的"尚未戴帽年份的正常历史整段删除，又把"曾 ST、现已摘帽"标的的 ST 时期样本完整保留，既未真正剔除制度噪声，又引入了用当期状态筛选历史的选择偏差。

系统 MUST 在诊断信息中披露因基金与北交所属口径被排除的标的数；系统 MUST 在命中样本上标记 `isSt`（该标的**当前**名称是否含 ST），并在结果口径说明中标注"未按历史 ST 状态过滤，ST 时期的样本仍在池内"。

#### Scenario: 场内基金被排除
- **WHEN** 候选池遇到 `isFund()` 为真的标的
- **THEN** 该标的的任何窗口都不作为候选

#### Scenario: 北交所被排除
- **WHEN** 某标的 `exchange = 'BJ'`
- **THEN** 其窗口不进入候选池

#### Scenario: 退市标的保留
- **WHEN** 某标的 `is_active = 0` 且行情库中保留其历史 K 线
- **THEN** 其历史窗口仍可作为候选

#### Scenario: 当前 ST 的标的仍进入候选池
- **WHEN** 某标的当前名称含 `ST` 且行情库中保留其历史 K 线
- **THEN** 其历史窗口与其它标的同等参与检索
- **AND** 命中的该标的上带 `isSt = true` 标记，供用户自行取舍

#### Scenario: 不再输出 ST 排除计数
- **WHEN** 任一检索完成
- **THEN** 诊断信息中不包含 `excludedSt` 字段
- **AND** 口径说明写明未按历史 ST 状态过滤

### Requirement: 结果按相似度排序且默认不截断

系统 SHALL 按 `rankScore` 降序返回命中结果。默认 `topK = 0` 表示**不截断**：全部通过形状门槛并完成重叠去重的命中都进入结果，统计聚合 MUST 基于全量命中。当请求显式指定 `topK > 0` 时，系统 SHALL 只保留前 `topK` 条，并在诊断信息与页面标记结果已截断；同时系统 MUST 给出截断前的命中总数，使"是否看全"可判断。同分时 SHALL 按 `score` 降序、再按形态窗口结束日期升序、最后按标的代码升序，保证相同请求得到相同顺序。

#### Scenario: 默认返回全部命中
- **WHEN** 请求未指定 `topK`，去重后命中 3120 条
- **THEN** 结果中的命中总数为 3120，`diagnostics.truncated = false`
- **AND** 扇形图与周期统计基于全部 3120 条样本，不因展示分页而被削减

#### Scenario: 显式截断被标记
- **WHEN** 请求 `topK = 100` 且去重后命中 3120 条
- **THEN** 命中集合只保留 100 条，`diagnostics.truncated = true`，命中总数仍报告 3120

#### Scenario: 同分排序确定
- **WHEN** 两条命中的 `score` 与 `rankScore` 完全相等
- **THEN** 二者按窗口结束日期升序、再按标的代码升序排列，重复执行结果一致

#### Scenario: 截断不因排序而误标
- **WHEN** 请求 `topK = 0` 且命中有 3120 条，页面只加载了第一页 50 条
- **THEN** `diagnostics.truncated = false`，页面显示"共 3120 条，可加载更多"
- **AND** 展示分页 MUST NOT 被表述为"结果被截断"

### Requirement: 命中明细支持分页读取

系统 SHALL 支持按偏移分页读取命中明细：单次最多返回 `pageSize` 条（默认 50），可读取从 0 到命中总数减一的任意区间。分页读取 MUST NOT 改变命中集合、排序或统计结果；相邻页之间 MUST NOT 重复或遗漏。后续路径等较重字段 SHALL 在分页读取时按需生成，系统 MUST NOT 要求一次性为全部命中生成路径。

#### Scenario: 翻页可读到全部命中
- **WHEN** 命中总数为 3120，页面按每页 50 条依次请求
- **THEN** 从 offset 0 一直请求到 3120，取到的命中无重复、无遗漏

#### Scenario: 分页不改变排序与相似度
- **WHEN** 同一请求分别读取 offset 0 与 offset 1000 的明细
- **THEN** 两条明细的 `score`、`rankScore` 与首次结果完全一致

#### Scenario: 分页结果附带路径
- **WHEN** 页面读取某一页命中明细
- **THEN** 该页每条命中带有后续路径（固定 20 点），而未被读取的命中不生成路径

### Requirement: 检索过程可观测、可取消且有诊断信息

系统 SHALL 在全市场检索期间推送进度事件，事件 MUST 包含已处理标的数、总标的数、百分比与当前阶段。系统 SHALL 支持取消进行中的检索；取消后 MUST 返回已完成部分的结果并标记为截断。系统 SHALL 在结果中提供诊断信息，至少包括：扫描标的数、扫描窗口数、因复权因子缺失被剔除的标的数、因历史长度不足被剔除的标的数、耗时。

#### Scenario: 进度事件按批推送
- **WHEN** 全市场检索正在扫描 5000 只标的
- **THEN** 系统按批（非逐只）推送进度事件，事件中的百分比单调不减

#### Scenario: 取消后返回部分结果
- **WHEN** 用户在进度为 40% 时取消检索
- **THEN** 返回已扫描部分的命中结果，`diagnostics.truncated = true`，并附告警说明结果不完整

#### Scenario: 剔除项不静默丢弃
- **WHEN** 候选池中有 120 只标的因复权因子缺失无法构建序列
- **THEN** `diagnostics.excludedNoFactor = 120`，且结果告警中包含该口径说明

### Requirement: 命中结果只按相似度排序，行业不参与排序

系统 SHALL 按 `score` 降序返回命中结果；同分时按形态窗口结束日期升序、再按标的代码升序，保证相同请求得到相同顺序。

系统 MUST NOT 为行业设置任何排序权重或排名分：请求中不存在 `industryBoost` / `industryWeight`，命中记录不含 `rankScore`。行业 MUST NOT 改变 `score`、`shapeSimilarity`、`minShapeSimilarity` 门槛判定，也 MUST NOT 改变结果顺序或 `topK` 截断所选的样本。

系统 SHALL 在每条命中上给出 `industry`（标的当前行业原文）与 `industryPeer`（是否与当前标的同行业）。判定级别由 `industryMatchLevel` 指定：默认 `primary` 取 `industry` 按 `-` 分隔的第一段（东财返回形如「食品饮料-饮料-白酒」），`full` 表示整串相等。任一侧 `industry` 为 `NULL` 时 `industryPeer = false`；MUST NOT 使用模糊匹配、包含匹配或推断出的行业名补齐。

`industryPeer` SHALL 只用于统计分组（同行业 vs 非同行业的胜率对照，见 `pattern-forward-return-stats`），不影响列表顺序。系统 MUST 在诊断信息中披露命中集内的同行业 / 非同行业 / 行业缺失样本数，并在口径说明中标注：行业为当前分类、存在前视偏差，行业只用于分组、不参与排序。

#### Scenario: 排序完全由相似度决定
- **WHEN** 命中的 `score` 分别为 0.95（非同行业）与 0.91（同行业）
- **THEN** `score = 0.95` 的命中排在前面
- **AND** 两条命中的相对顺序不因行业标记而改变

#### Scenario: 行业不改变相似度与门槛
- **WHEN** 某同行业候选的 `shapeSimilarity = 0.4`，低于请求门槛 0.9
- **THEN** 该候选不出现在结果中，也不因其可补充同行业样本而入选

#### Scenario: 行业缺失不误判也不排除
- **WHEN** 某命中标的的 `securities.industry` 为 `NULL`
- **THEN** 该命中 `industryPeer = false`，仍保留在结果中
- **AND** 诊断信息中的行业缺失样本数加一

#### Scenario: 当前标的无行业时分组退化并告警
- **WHEN** 当前标的的 `securities.industry` 为 `NULL`
- **THEN** 全部命中 `industryPeer = false`
- **AND** 结果告警包含"当前标的无行业数据，无法按同行业分组"

#### Scenario: 一级行业与全路径的判定差异
- **WHEN** 当前标的行业为「食品饮料-饮料-白酒」，某候选为「食品饮料-食品-肉制品」
- **THEN** `industryMatchLevel = 'primary'` 时 `industryPeer = true`
- **AND** `industryMatchLevel = 'full'` 时 `industryPeer = false`

#### Scenario: 本股范围下分组恒为同组
- **WHEN** `scope = 'stock'`，全部候选与当前标的为同一只股票
- **THEN** 全部命中 `industryPeer = true`
- **AND** 统计上非同行业组样本数为 0，对照表标注样本不足

