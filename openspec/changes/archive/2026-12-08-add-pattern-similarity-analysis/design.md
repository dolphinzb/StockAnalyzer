## Context

项目现状（已核实）：

- 行情库 `market_data.db` 是唯一 K 线事实源：`kline_daily_raw`（`PRIMARY KEY (stock_code, trade_date)`，无 `adjust_type`）+ `adjust_factors`（`qfq_factor` / `hfq_factor`）+ 周/月派生表。业务库的三张 `kline_*` 表已停写。
- 复权序列由 `marketRepository.readAdjustedDaily` 现算（`close_raw × qfq_factor`），因子缺失时返回空数组，不退化。
- 已有能力：`shared/indicators/*`（MA/EMA/MACD/KDJ/RSI/BOLL）、`shared/patterns/*`（32 种固定长度经典形态 + `computeTrend`）、`useKlineChart`（手写 Canvas，含 `scrollToIndex` / `setPatternMarkers`）、`handleValidated` + preload「一能力一 `xxxAPI`」的 IPC 约定。
- 缺失：任何序列相似度实现、跨股批量扫描服务、事件后收益统计、ATR/波动率类指标、结果持久化表。
- 行业数据已落库（`add-security-industry-data` 已归档）：`securities` 有 `industry` / `industry_source` / `industry_synced_at` 三列，`industry` 为东财 F10 `jbzl[0].EM2016` 原文，形如「食品饮料-饮料-白酒」，当前值覆盖式写入、无历史版本；`marketRepository.listSecurities` 已返回 `industry`，取值无需新增查询。覆盖率非 100%（`failed` / `skipped` / 未同步的标的为 `NULL`）。
- 指数 K 线**未入库**，`market_data.db` 无指数表，代码库无 `000300` / `benchmark` 相关实现。

约束：`KlineData.adjustType` 仅声明 `'' | 'qfq'`；渲染进程 `KlineChartPanel` 接收按 `tradeDate` 升序的 `KlineData[]`；大盘 Canvas 一次性绘制全量序列是现有默认规模。

## Goals / Non-Goals

**Goals:**

- 以任意长度日线窗口（默认 20 根）为检索标的，支持本股历史与全市场两种范围，结果可解释、可复现。
- 回答"该形态出现后上涨占比是否更高"：以**胜率与基线胜率之差**为第一性指标，收益分位数与 MFE/MAE 说明"涨多少、跌多少"，并按趋势/波动率/量能/市场环境分层。
- 行业只用于「同行业 vs 非同行业」的胜率分组对照，不参与排序、不进入 `score`、不改变形状门槛（见 D13）。
- 单股检索百毫秒级（实测热缓存 43~106 ms）；全市场检索分钟级可完成，带进度与取消（实测 339 s / 404 MB，零迁移约束下的物理下限，见 D7 的分层目标）。
- 纯函数算法可单测；零新增依赖、零数据库迁移。

**Non-Goals:**

- 不做 DTW / 动态时间规整（窗口定长时收益低且语义漂移，见 D2）。
- 不做特征持久化表、倒排索引、SAX 索引（首版暴力扫描够用，见 D7）。
- 不做周线/月线/分钟级相似性；不做机器学习训练；不做自动交易信号。
- **不做超额收益与市场基准**（已确认，见 D8）：本期不计算、不展示"跑赢市场"；指数基准留待独立变更。
- 不按 ST 状态过滤候选（已确认，见 D4a），也不做行业与相似度分数的融合打分（行业只作用于排序，见 D13），不做图上自由框选区间。
- 不修改 `adjustType` 联合类型、不改动既有 K 线 IPC 契约。

## Decisions

### D1 形状表示：窗口内复权收盘价按首日归一，只比"形状"，不比"价位"

候选表示 `r_i = close_i / close_0`（i = 0..n-1，`close` 为前复权收盘价）。

- **为什么不用绝对价格**：不同价位、不同年代、不同波动率的股票，绝对距离无意义。
- **为什么不用日收益率序列**：日收益率噪声大，两根"都在缓涨"的曲线距离可能很远，人眼却认为高度相似；且它与"整体走势形状"的直觉不一致。
- **为什么不用 PIP / SAX**：首版追求可实现与可解释，PIP 的拐点选择本身需要调参，SAX 会损失精度且只在做索引时才有收益。
- **多通道**：主通道只用收盘价形状；幅度（窗口累计收益差）与波动率（窗口内日收益标准差）作为**惩罚项**而非独立通道，避免多通道权重不可调。

### D2 相似度度量：Pearson 为主 + 幅度/波动率惩罚，分数落在 [0,1]

```
shapeSim = pearson(r_current, r_candidate)                  // [-1, 1]
ampSim   = 1 - min(1, |R_cur - R_cand| / max(|R_cur|, |R_cand|, 0.02))   // R = 窗口累计涨幅
volSim   = 1 - min(1, |V_cur - V_cand| / max(V_cur, V_cand, 0.005))      // V = 日收益标准差
score    = 0.7*max(0, shapeSim) + 0.2*ampSim + 0.1*volSim
```

- 归一化后，Pearson 与"归一化欧氏距离"单调等价，选 Pearson 是因为它天然落在 [-1,1]、阈值语义直观、且对幅度不敏感。
- 硬门槛：`shapeSim >= minShapeSimilarity`（**默认 0.9**，见下方实测：0.6 会让全市场命中数十万条、区分度过低）才进入候选，避免用 `score` 的加权项把形状不像的样本捞进来。
- **为什么不采用 DTW**：窗口定长时 DTW 只会额外匹配"被拉伸的同一段行情"，语义已经从"形状相似"漂移成"节奏相似"；且 O(n²) 成本会直接吃掉全市场的可行性预算。
- 备选（记录在案，不做）：多尺度窗口（10/20/40 分别检索后合并）—— 会让"命中数"与"样本独立性"更难解释，首版不做。

### D3 复权口径：用前复权即可，不扩 `adjustType`

前复权与后复权在同一套因子下只相差一个常数比例因子，**窗口归一化后完全等价**。因此：

- 检索输入统一为 `readAdjustedDaily(code, 'qfq')`；不复权数据禁止进入（除权日会造出假跳空，被误判为暴跌/暴涨形态）。
- 因子缺失（`readAdjustedDaily` 返回空）的股票不进入候选池，在诊断信息中单独计数披露，不静默丢弃。
- 因此**不需要**把 `KlineData.adjustType` 扩到 `'hfq'`，也不修改 `kline-*` 任何既有 requirement。

### D4 检索范围：默认全市场，单股作为对照

- `scope = 'market'`（默认）：候选池 = `securities` 中满足 D4a 口径的标的。
- `scope = 'stock'`：候选池只有当前股票自身历史，作为"这只票自己的习性"对照。
- 两个范围走**同一条** `analysis:pattern-similarity` 通路（同契约、同算法），只是候选池不同；避免维护两套实现。

### D4a 候选池口径：只保留 A 股普通股，排除基金、北交所与 ST

已确认口径：

- **排除场内基金（ETF/LOF）**：`isFund(code)` 为真（即 `type = 'FUND'`）。理由：ETF 是一篮子股票的映射，形态本质是指数行为；大量 ETF 跟踪同一指数会造成重复加权，与个股样本混池会让"随机持有一只的期望"失真。`isFund()` 是既有单一事实源，零成本。
- **排除北交所**：`exchange = 'BJ'`。理由：30% 涨跌幅制度使后续收益理论上限与主板差一个数量级，且数据覆盖与流动性噪声显著。`exchange` 是 `securities` 既有列，零成本。
- **不排除 ST**（已确认）：不再按 `securities.name` 含 `ST` 判定剔除。
- **保留退市标的**（`is_active = 0`）：行情库保留其历史 K 线，纳入才能缓解幸存者偏差，与 D8 的 `includeInactive` 一致。

**为什么不做 ST 过滤**：库内只有 `securities.name` 的**当前**名称，没有历史 ST 状态表，按当前名称过滤会同时错两次：

1. "当前仍是 ST"的标的，其**尚未戴帽年份**的正常历史被整段删除 —— 误删干净样本；
2. "历史上曾为 ST、现已摘帽"的标的完整保留，其 ST 时期（±5%）样本仍在池内 —— 脏样本并未剔除；
3. 净效果是既没消除制度噪声，又引入"用当期状态筛历史"的选择偏差，还平白损失 313 只（4.0%）标的的样本。

因此候选池**不按 ST 过滤**，改为：命中样本打 `isSt`（当前名称）标签供用户自行取舍，口径说明标注"未按历史 ST 状态过滤，ST 时期样本仍在池内"；诊断信息不再输出 `excludedSt`。若将来拿到历史 ST / 曾用名数据，可在窗口级精确过滤，作为独立变更。


### D5 候选窗口合法性约束（防前视与自证）

一个候选窗口合法当且仅当：

1. 窗口内 K 线根数 == `windowLength`（按 bar 计，不按日历日计，停牌期间不产生 bar）；
2. 窗口右端之后至少还有 `max(horizons)` 根 K 线（否则后续行情不完整）；
3. 窗口与"当前形态窗口"在时间上不重叠；
4. 窗口首尾日历跨度 ≤ `windowLength × 3`（排除长期停牌导致窗口跨越数年）；
5. 候选所在股票上市时间足够（上市后 bar 数 ≥ `windowLength + maxHorizons`）。
6. 若指定 `rangeStart`，窗口起点不早于该日期。

`asOfDate`（默认最新交易日）是硬截断：当前窗口右端必须恰好等于 `asOfDate`，其后的任何 bar 不参与当前形态的计算。

### D6 重叠样本去重（NMS）

候选按 `score` 降序贪心选取，若某候选与**已选中**任一命中窗口在时间上的重叠比例 > 50%，则丢弃。理由：相邻窗口高度重叠时，实质是同一段行情被统计多次，会把样本数虚高数倍、让胜率与分位数失真。同一只股票内部去重；跨股票天然不重叠。

### D7 全市场性能：逐股流式 + 全量命中 + 分页传输 + 进度事件

- 主进程 `analysisService` 逐股读取前复权序列，滑窗计算，候选写入全局集合后释放该股序列（序列不驻留，命中记录驻留）。
- 汇总后全局排序 → NMS → **默认不截断**（`topK = 0`）；显式 `topK > 0` 时才截断，并同时报告截断前总数。
- 为什么去掉"每股 Top-N 20"：实测该上限对 `scope='stock'` 也生效，使本股范围最多只返回 20 条、`topK` 失效；而它原本只是全市场内存护栏，不是统计口径。改为全量收集后，内存由"命中记录"而非"每股序列"决定（记录只含分数、区间、上下文与各周期收益，不含路径）。
- 传输分页：`run` 只返回首页 50 条明细 + 命中总数，其余按需通过 `analysis:pattern-similarity:hits` 分页读取；后续路径只在读取该页时生成，避免为几万条命中一次性算路径。
- 汇总后全局排序 → NMS → （`topK > 0` 时截断）。
- 早停剪枝：Pearson 累加时可用部分和相关上界提前终止，形状明显不符的候选不进入完整计算。
- 进度事件节流：每 N 只股票或每 500ms 发一次，不逐股 `webContents.send`。
- 预算（已按实测修正）：原目标"≤ 5 s"是**错误估算**——它只算了窗口打分（1700 万 × 20 点 Pearson ≈ 3.5 亿次乘加，纯 CPU < 1 s），漏掉了逐股读库这个占 99% 的项（5562 只 × 2 次查询 + 行物化 + 因子展开，平均 61 ms/只）。修正为分层目标：

  | 场景 | 目标 | 实测 |
  |---|---|---|
  | 单股检索 | P50 ≤ 300 ms | 43~106 ms ✅ |
  | 全市场（零迁移、现算复权） | 分钟级可完成 + 进度 + 可取消，**不承诺秒级** | 339 s / 404 MB |
  | 全市场（预处理后：序列预热或预聚合） | ≤ 60 s | 未实现，属后续变更 |

  "5 s 级"目标只在"内存中已有全部前复权序列"或"预聚合表"的前提下有意义，不属于本变更的验收标准；本变更也不为凑这个目标而牺牲窗口完整性与统计口径。
- **为什么不做特征表/索引**：结果集随窗口长度、阈值、asOf 变化，缓存命中率低；先验证价值再投入索引工程。

**实测（2026-12-08，本机 6.2 GB 真实行情库，task 6.3）**：

| 场景 | 实测 |
|---|---|
| 候选池（旧口径，含 ST 过滤） | 证券总数 7814，市场池 5249（排除基金 1894 / 北交所 358 / 当前 ST 313，退市 218 保留） |
| 候选池（新口径，不按 ST 过滤） | 市场池 **5563**（仅排除基金 1894 / 北交所 358；退市 339 只默认纳入） |
| 扫描规模 | 5249 只、16 143 937 个合法窗口（窗口 20、asOf=最新交易日） |
| 全市场一次（topK=100 截断，旧口径） | **229 s**（纯扫描），RSS 582 MB → 峰值 1068 MB |
| 全市场一次（门槛 0.6、不截断，旧口径，300 s 上限时取消于 3446/5249 只） | 356 153 条命中，RSS 峰值 **3053 MB**，分页 200 条耗时 1.45 s |
| **全市场一次（默认参数：门槛 0.9、不截断、候选池含 ST、无基准构建）** | **12 519 条命中**，扫描 **5563 只 / 1730 万窗口**全部完成，耗时 **339 s（冷）/ 158 s（热）**，RSS 峰值 **404 MB**，基线 273 104 条可用；T+5 胜率 49.5%（中位数 0），胜率差 +1.15 pp；市场环境分档 strong 6272 / weak 6247 |
| 行业分组口径（task 6.7） | `primary`：同行业 356 / 非同行业 12 163，胜率差 T+1 +1.58 pp → T+20 −0.51 pp，区间宽约 ±5 pp；`full`：同行业 98 / 非同行业 12 421，胜率差 +0.24~+4.66 pp，区间宽约 ±9 pp。两组区间均大幅重叠，**没有可宣称的显著差异**；默认取 `primary`（样本更足、区间更窄） |
| 含/不含退市样本对比（task 6.2） | 12 519 → 11 625 条（−7.1%），扫描 5563 → 5224 只；**T+5 胜率 49.509% → 49.514%（差 0.005 pp）**、中位数均为 0、均值 0.935% → 0.899%、胜率差 +1.150 → +1.128 pp。结论：退市样本影响命中数量，但几乎不改变胜率/中位数结论 |
| 单股全量命中（不截断，window 20） | 600519 → 206 条 / 000001 → 193 条，耗时 112~130 ms |
| 单股一次（热缓存） | 43~106 ms；冷启动首次运行 134~1332 ms |

结论：原"5 s"目标在**零迁移 + 现算复权**的约束下不成立（数据体量 6.2 GB、有效 bar 约 1700 万根，顺序读本身就要 60 s 以上）。实测 339 s 中约 99% 是逐股 `readAdjustedDaily`（每股 2 次查询 + 因子 Map 展开 + 行对象化），窗口打分占比可忽略，因此调 `perStockCap`、加早停剪枝都无法改变量级。可行的提速手段（均超出本变更边界，归入 OQ6 的后续变更）：① 预热并持久化每股前复权序列/窗口矩阵；② 加 `(trade_date, change_percent)` 覆盖索引；③ 把扫描移到独立执行体（worker）以免阻塞 UI。本变更保留逐股流式 + 进度 + 取消，页面按"长任务"呈现（见 task 5 的进度/取消），口径说明不承诺秒级。

**实测：形状门槛与命中量（600519、窗口 20、全市场 5206 只 / 16 175 668 个窗口）**：

| `minShapeSimilarity` | NMS 前候选 | NMS 后命中 |
|---|---|---|
| 0.60 | 3 476 941 | 480 258 |
| 0.70 | 2 086 963 | 367 819 |
| 0.80 | 645 372 | 198 601 |
| 0.85 | 176 917 | 93 795 |
| 0.90 | 12 400 | 11 639 |
| 0.95 | 33 | 33 |
| 0.98 | 0 | 0 |

**曲线极陡**：0.7 相对 0.6 只降 23%（NMS 每段只保留最高分代表，弱候选本来就不占名额）；0.8 降 59%；0.85 降 80%；**0.9 直接掉到 1.2 万（降 97.6%）**；0.95 只剩 33 条。原因是 20 日归一化走势里，大盘共同波动让 0.6~0.8 只能算"走势同类"，0.9 以上才接近"几乎同形"。默认值取 0.6 会让全市场结果达到数十万条，实际无法浏览；**已采用 0.9 作为默认值**（约 1.2 万条，配合分页可读），0.85 保留为"放宽"档，0.8 以下只适合本股范围（本股仅数百条，低门槛更合理）。

**已修复的实测问题**：

- 每股 Top-N=20 的截断曾对 `scope='stock'` 同样生效，使本股范围最多 20 条 → 已移除，改为全量收集 + 分页传输。
- 基线 `perStockCap=50` 曾使本股范围基线恒为 50 < 100、永远不可用 → 本股范围放宽到 300，全市场仍为 50（内存口径不同）。
- 滑窗打分曾为每个窗口分配归一化数组，全市场上千万次调用造成 GC 压力 → 新增 `scoreSimilarityWindow`（Pearson 对缩放不变，直接按区间算），通过门槛后才分配数组。

**仍未决定的实测问题（OQ6）**：全市场默认不截断时命中 356k 条、RSS 峰值 3.0 GB。功能可用，但对 4 GB 堆的 Node 太贴近上限，且 356k 行本身也不可浏览；需要决定是"全市场加命中上限（默认 2 万，披露总数）"，还是"统计全量 + 明细只保留排名前列"。

**行业实测与结论**：`primary` 排序加权下首批 50 条全为同行业（全量命中里同行业 9568/356153），`full` 仅 9/50——即排序加权把"全市场检索"变成了单一板块的浏览体验，且一旦 `topK>0` 连统计也退化。故已删除排序加权（D13），行业改为分组对照。全量同行业占比 356/12 519 ≈ 2.8%，分组后同行业组样本通常数百条，够做区间对照。

### D8 统计口径

- **Horizon**：默认 `[1, 3, 5, 10, 20]` 个**交易日**（按 bar 前进，不按日历日）。
- **每个 horizon 输出**：`sampleSize`、`mean`、`median`、`winRate`、`p10/p25/p75/p90`、`mfe`（最大有利偏移）、`mae`（最大不利偏移）、`mfeDay` / `maeDay`（偏移出现于第几根）。
- **必须给中位数**：收益分布右偏，只看均值会被少数暴涨样本带偏。
- **第一性指标是胜率及其与基线的差**：用户要回答的是"这个形态后续上涨的占比是否更高"，因此每个周期 MUST 同时给出命中胜率、基线胜率与差值；只给命中胜率等于没有参照。收益分布（中位数/分位带）用于回答"涨多少、跌多少"。
- **不做超额收益与市场基准**（已确认）：本期不计算、不输出 `excess*` / `benchmarks`，页面也不展示"跑赢市场"类指标。原因：库内无指数表，等权平均不是可投资基准（小盘股主导、易混入基金/北交所/异常标的），且它与"上涨占比"是不同维度的问题；等未来接入沪深300 等指数数据，再作为独立变更加回。没有基准带来的误读风险由"胜率 vs 基线"与"市场环境分层"共同缓解，并在口径说明中明确"未扣除大盘涨跌"。
- **随机窗口基线（剥离"任意窗口"效应）**：统计**全体合法窗口**的后续收益分布作为对照：样本口径与命中样本完全一致（同 `scope`、同 `windowLength`、同 `asOfDate` 截止、排除与当前窗口重叠），并在遍历时顺带累计 —— 相似度扫描本就要遍历所有窗口，后续收益只是对同一段内存序列多读 `horizons` 根，边际成本可忽略。为保证内存可控与结果可复现，采用**确定性等距抽样**：每只标的按固定步长最多取 `perStockCap = 50` 个窗口（本股范围放宽到 300，否则凑不到 100 条），步长由 `hash(stockCode)` 决定，同参数必然产出同一批样本（不使用随机数）。基线另按 `trend` 维度分档。输出每 horizon 的完整分布，并计算**基线经验百分位**：命中样本中位数落在基线分布中的百分位（0~100）。基线有效样本 < 100 时标记不可用。首版**不做显著性检验**，不输出 p 值。
- **路径形态**：每个命中片段输出降采样到固定点数的归一化后续路径（默认 20 点），用于 spaghetti 叠加与路径聚类；`mfe/mae` 与其出现时点覆盖"先跌后涨 / 冲高回落"的语义，不另做聚类算法（首版）。

### D9 条件分层（"结合趋势"的落地方式）

趋势**不进入相似度打分**，而是作为**分层维度**：

- 维度：`trend`（前置 MA20 斜率 + 60 日累计涨幅 → up/down/flat）、`volatility`（20 日收益标准差 → 低/中/高）、`volume`（窗口均量 / 前 60 日均量 → 缩量/平量/放量）、`marketRegime`（同期**候选池等权累计收益** 20 日为正/为负 → 强/弱）。
- `marketRegime` 的等权日收益由扫描过程本身累计得到（每个交易日对候选池内当日有行情的标的取涨跌幅算术平均），**只用于分档，不作为超额基准**；因此它不引入额外查询，也不随"本期不做超额"而消失。
- 每个维度每个桶独立计算 D8 的全部指标，输出 `byCondition[]`。
- 分桶内样本数 < 10 时，该桶**不给出结论**，只保留样本数并在 UI 标记"样本不足"；分桶与总体的差异不解释为因果。

这样能直接回答"趋势向上时该形态后 5 日胜率 62%，向下时 41%"，而不是一个不可解释的综合分。

### D10 呈现：分位数扇形图，不给单条预测线

- 主图：以 T+N 为横轴，画 `p10/p25/p50/p75/p90` 五条分位线组成的扇形带（叠加当前股票的"形态窗口后实际已走出的部分"作为参照）。
- 辅图：命中片段的归一化后续路径 spaghetti 叠加（最多 50 条，超出按相似度取前 50）。
- 表格：逐 horizon 的样本数/胜率/基线胜率/胜率差/中位数/均值/MFE/MAE（胜率三列排在最前，直接回答"上涨占比是否更大"）；分层视图为可折叠分区。
- 基线对照：统计表增加「vs 随机基线」列组（基线中位数、命中中位数、差值、基线百分位）；扇形图叠加基线 `p25~p75` 虚线带，让"形态带的偏离"直接可见。
- 不出现超额列、市场基准或"跑赢市场"类文案。
- 命中列表：代码、名称、区间、`score`、同行业/当前 ST/行业缺失标签、各 horizon 收益，按 `score` 降序（行业标记不影响顺序），可切换按任一周期收益排序；默认**不截断**，首屏 50 条 + "加载更多"可翻到全部（显示总数），只有显式 `topK>0` 才提示"已截断"；点击 → 在 K 线图上滚动定位并高亮该区间。
- 行业对照：新增「同行业 vs 非同行业」表，按周期给两组样本数、胜率、Wilson 95% 区间与胜率差；样本 < 10 显示"样本不足"；附"样本非独立、区间仅供参考"提示。
- **样本数 < 10 时**：只展示命中列表与扇形图，隐藏"胜率/结论"类文案，显示"样本不足，仅供观察"。

### D11 计算位置：算法在 `shared/`，重计算在主进程

- `shared/analysis/*` 为纯函数（无 IO、不依赖 `electron`），与 `shared/patterns/*` 同构，可被两端 import、可直接单测。
- 全市场检索、市场环境累计、统计聚合全部在主进程；渲染进程只做展示型聚合（排序、筛选、格式化），不重复跑大计算。
- 单股模式也走 IPC：保证只有一套代码路径，且避免把"全量历史序列 + 全市场聚合"这类未来可能变重的逻辑绑死在渲染进程。

### D12 契约草图

```ts
type SimilarityScope = 'stock' | 'market';
type TrendBucket = 'up' | 'down' | 'flat';
type VolatilityBucket = 'low' | 'mid' | 'high';
type IndustryMatchLevel = 'primary' | 'full';  // 一级行业相等 / 全路径相等

interface PatternSimilarityRequest {
  stockCode: string;
  asOfDate?: string;          // 默认最新交易日
  windowLength?: number;      // 默认 20
  scope?: SimilarityScope;    // 默认 'market'
  minShapeSimilarity?: number;// 默认 0.9
  topK?: number;              // 默认 0 = 不截断；>0 显式截断
  horizons?: number[];        // 默认 [1,3,5,10,20]
  rangeStart?: string;        // 可选，历史检索起点
  includeInactive?: boolean;  // 是否纳入退市样本，默认 true
  industryMatchLevel?: 'primary' | 'full'; // 行业分组口径，默认 'primary'（只用于统计分组）
}

interface SimilarityHit {
  stockCode: string;
  stockName: string | null;
  startDate: string;
  endDate: string;
  score: number;
  shapeSimilarity: number;
  amplitudeDiff: number;
  volatilityDiff: number;
  industry: string | null;    // 该标的当前行业原文，可能为 null
  industryPeer: boolean;      // 是否与当前标的同行业（分组口径见请求），仅用于统计分组
  context: { trend: TrendBucket; volatility: VolatilityBucket; volume: VolumeBucket; marketRegime: 'strong' | 'weak'; isSt: boolean };
  forwardReturns: Array<number | null>;  // 与请求 horizons 一一对应，数据不足为 null
  path: number[];                        // 归一化后续路径，固定 20 点（分页读取时生成）
  mfe: number | null; mae: number | null; mfeDay: number | null; maeDay: number | null;
}

interface ForwardReturnSummary {
  horizon: number;
  sampleSize: number;
  mean: number | null; median: number | null; winRate: number | null;
  p10: number | null; p25: number | null; p75: number | null; p90: number | null;
  mfe: number | null; mae: number | null; mfeDay: number | null; maeDay: number | null;
  insufficientSample: boolean;
}

interface BaselineStats {
  available: boolean;
  sampleSize: number;
  sampling: { method: 'deterministic-stride'; perStockCap: number; seedRule: 'hash(stockCode)' };
  overall: ForwardReturnSummary[];
  byTrend: Array<{ bucket: TrendBucket; stats: ForwardReturnSummary[] }>;
}

interface BaselineComparison {
  bucket: 'overall' | TrendBucket;
  horizon: number;
  hitMedian: number;
  baselineMedian: number;
  medianDelta: number;        // hitMedian − baselineMedian
  winRateDelta: number;
  baselinePercentile: number; // 0~100，hitMedian 在基线分布中的经验百分位
}

interface PatternSimilarityResult {
  request: Required<...>;
  current: { stockCode: string; startDate: string; endDate: string; closeSeries: number[] };
  /** 首页命中明细（offset 0，最多 HIT_PAGE_SIZE=50 条，path 为空数组） */
  hits: SimilarityHit[];
  /** 截断（若 topK>0）前的命中总数；默认 topK=0 时即全部命中数 */
  totalHits: number;
  /** 首页大小，供页面据此判断是否需要"加载更多" */
  hitPageSize: number;
  aggregate: ForwardReturnSummary[];
  byCondition: Array<{ dimension: 'trend' | 'volatility' | 'volume' | 'marketRegime'; bucket: string; stats: ForwardReturnSummary[] }>;
  // 本期不含 benchmarks / excess 字段（D8）
  /** 同行业 vs 非同行业的胜率对照（D13） */
  industryComparison: Array<{
    horizon: number;
    sameIndustry: { sampleSize: number; winRate: number | null; ciLower: number | null; ciUpper: number | null };
    otherIndustry: { sampleSize: number; winRate: number | null; ciLower: number | null; ciUpper: number | null };
    winRateDelta: number | null;
    insufficientSample: boolean;
  }>;
  baseline: BaselineStats;
  comparison: BaselineComparison[];
  diagnostics: {
    scannedStocks: number; scannedWindows: number;
    excludedNoFactor: number; excludedInsufficientHistory: number;
    /** 最终命中集内的行业构成，用于观察加权是否让样本过度集中 */
    hitsSameIndustry: number; hitsOtherIndustry: number; hitsMissingIndustry: number;
    elapsedMs: number; truncated: boolean;
  };
  warnings: string[];
}

/** 分页读取命中明细（path 在此时按需生成） */
interface PatternSimilarityHitsQuery {
  requestId: string;
  offset: number;      // 0 起
  limit: number;       // 1~200，默认 50
}

interface PatternSimilarityHitsPage {
  requestId: string;
  offset: number;
  total: number;
  items: SimilarityHit[];
}
```

IPC：

- `analysis:pattern-similarity:run` — `(request: PatternSimilarityRequest) → PatternSimilarityResult`（明细仅首页 50 条）
- `analysis:pattern-similarity:hits` — `(query: PatternSimilarityHitsQuery) → PatternSimilarityHitsPage`（按偏移读明细，附带路径）
- `analysis:pattern-similarity:progress` — 主进程推送 `{ requestId, phase: 'scan'|'aggregate', processed, total, percent }`
- `analysis:pattern-similarity:cancel` — `(requestId) → void`（长任务可取消，返回已算部分并标记 `truncated`）

传输体积控制：`run` 只带首页 50 条、`path` 恒为空；分页每次最多 200 条，每条 `path` 固定 20 点，单次响应量级在几十 KB。主进程只缓存最近 1 次检索的命中集合（含 resolved request），超出即释放，避免长驻内存。

### D13 行业：只用于分组对照，不参与排序

行业数据已具备（`securities.industry`，东财三级全路径，见 Context）。目标是回答"同一个形态，在同行业股票里比在非同行业股票里更容易涨吗"，而不是把同行业排到前面。

**为什么删掉排序加权**：`rankScore = score × (1 + 0.2 × peer)` 在 `minShapeSimilarity = 0.9` 的窄分带上等于"任何同行都排在所有非同行之前"（`0.9 × 1.2 = 1.08 > 1.0`），列表首屏被单一行业占满；用户一旦把 `topK` 设为 100/500，统计样本也退化成单板块。这个机制既不回答用户的问题，又会污染结论，故**整体删除**（`industryBoost` / `industryWeight` / `rankScore` 一并移除），命中一律按 `score` 降序。

**保留并强化的部分**：

- **分组口径**：命中标记 `industryPeer`，判定级别由 `industryMatchLevel` 指定——默认 `primary` 取 `industry` 首段，`full` 取整串相等；任一侧 `NULL` 一律 `false`，不做模糊/包含匹配。默认取 `primary` 是因为 `full`（如「白酒」）在 0.9 门槛下命中很少，切换后经常凑不满 10 条、无法对照。
- **统计输出**：每个 horizon 两组（同行业 / 非同行业）各给 `sampleSize`、`winRate` 与 **Wilson 95% 区间**，并给 `winRateDelta`；任一组 < 10 时该组置 `null`、差值置 `null`。
- **不给 p 值**：命中样本不独立（同一标的多个不重叠窗口、同行业标的共享行业冲击），朴素两比例检验会高估显著性。只给区间与样本数，并在结果中写明"区间为描述性统计，不构成显著性结论"；不用"显著/不显著"措辞。
- **缺失与降级**：当前标的无行业时全部 `industryPeer = false`，非同行业组即全量、对照无意义，追加告警"当前标的无行业数据，无法按同行业分组"。
- **前视偏差**：行业只有当前值，历史片段按当前归属分组，重组/更名会让历史归属不一致。该偏差影响分组归属、不影响 `score` 与顺序，必须在口径说明中披露，且不得把结果表述为"同行业历史表现"。
- **`scope = 'stock'` 退化**：全部命中都是当前标的，`industryPeer` 恒为 `true`，非同行业组为 0 条，对照表标注"本股范围无对照样本"。
- **诊断**：保留 `hitsSameIndustry` / `hitsOtherIndustry` / `hitsMissingIndustry`，让"分组样本有多少"在页面上可见。

## Risks / Trade-offs

- **[样本量天然稀缺]** 单股 3000 根日线、30 根窗口 → 不重叠候选仅约 100 个，高相似度样本常个位数，统计推断不可靠 → 默认全市场；显式展示样本数；n < 10 时禁止给结论。
- **[重叠样本导致样本数虚高]** → D6 NMS + 诊断信息里同时输出"命中数"与"有效样本数"。
- **[幸存者偏差]** 只取 `is_active=1` 会系统性剔除失败股 → 默认 `includeInactive = true` 纳入退市样本（历史 K 线保留在库），并在 UI 说明样本池口径。
- **[参数自由度过拟合]** 调窗口/阈值/分档总能凑出高胜率 → 固定默认参数、结果页显式展示所用参数、提供参数敏感性对比而不是让用户随意调参后当真。
- **[不做超额带来的误读]** 没有市场基准时，牛市里任何形态的绝对收益都好看，用户可能把 beta 当 alpha → 以"胜率 vs 基线胜率"作为主参照（基线本身跨时间采样，能部分抵消），再按市场环境（强市/弱市）分层看胜率差；口径说明明确"未扣除大盘涨跌，不代表跑赢市场"。等接入指数基准后可通过独立变更加回。
- **[不按 ST 过滤的制度噪声]** 无历史 ST 状态表，ST 时期 ±5% 的样本仍会进入池内，使尾部略窄；当前 ST 的标的也会出现在命中里 → 命中打 `isSt` 标签、口径说明如实披露；不做基于当前名称的伪过滤（会误删干净历史且漏掉摘帽标的的 ST 时期）。
- **[分组样本天然不均衡]** 同行业命中通常只占几个百分点（实测 356/12 519 ≈ 2.8%），分组对照的"同行业"一侧区间会很宽，容易看不出差异 → 每组样本 < 10 时置 null；页面同时显示样本数与区间，避免用点估计下结论；`full` 口径下样本更少，默认取 `primary`。
- **[样本相关导致区间被误读]** 同一标的的多个窗口、同行业标的共享行业冲击，使样本不独立，Wilson 区间会偏窄 → 明确标注"描述性统计、不构成显著性结论"，不输出 p 值、不使用"显著"措辞。
- **[行业为当前值造成前视偏差]** 历史片段按当前行业归属分组，重组、更名、行业调整会让历史归属不一致 → 只影响分组归属，不影响 `score` 与顺序；口径说明明确标注，不宣称"同行业历史表现"。
- **[行业覆盖率]** 实测覆盖 5563/5563 = 100%；未同步标的仍保留 `NULL` 降级（`industryPeer = false`）与告警。
- **[全市场耗时与内存]** 默认参数（门槛 0.9、不截断、含 ST、无基准构建）实测：12 519 条命中、扫描 5562 只 / 1730 万窗口、339 s、RSS 峰值 404 MB、基线可用。门槛 0.6 + 不截断时曾达 356k 条 / 3.0 GB，说明默认门槛同时是内存保护。分钟级由数据体量决定（99% 时间在逐股读库），不设秒级预算；提速与"不阻塞 UI"移交 OQ6 的后续变更。
- **[停牌与新股缺口]** → D5 约束 1/4/5，诊断信息披露剔除数量。
- **[前视偏差]** → `asOfDate` 硬截断 + 候选右端留足 horizon + 与当前窗口不重叠。
- **[基线抽样偏差]** 每只标的只取最多 50 个窗口，可能与全量分布有偏差 → 确定性等距抽样 + 样本量显式披露 + 基线只作参照、不参与命中排序；若基线与命中样本的年份分布差异过大，在告警中提示。实测全市场基线 17~26 万条样本、可用；`scope='stock'` 曾受 50 上限约束恒 < 100，已改为本股范围上限 300，可凑够 100 条基线。
- **[基线与命中样本不可直接做显著性比较]** 命中样本是极值筛选结果、基线是全体抽样，两者不独立同分布 → 只给中位数差、胜率差与经验百分位，不给 p 值，避免被当成统计检验结论。
- **[统计被误读为预测]** → 全部 UI 文案用"相似历史片段后续行情分布"，不出现"预测概率/上涨概率 XX%"这类措辞；扇形图代替单条预测线。

## Migration Plan

- 无数据库迁移、无数据回填、无破坏性契约变更（候选池过滤全部基于 `securities` 既有列与 `isFund()`，不新增列）。
- 上线靠"新增"：新 IPC 通道 + preload 新 `analysisAPI` + 新页面路由 + 侧边栏新菜单项。
- 回滚：移除菜单入口与 IPC 注册即可；`shared/analysis/*` 为独立纯函数库，无外部依赖残留。
- 灰度：先在 `scope = 'stock'` 上验证算法与统计口径（热缓存 43~106 ms、可快速迭代），确认信号存在后再默认切到全市场；全市场为分钟级长任务，页面按进度+取消呈现。

## Open Questions

已定案的项记录在此，避免后续实现再次动摇：

1. ~~等权基准与超额收益~~ → **已确认本期不做**：不计算、不输出超额，也不展示市场基准；主参照改为"胜率 vs 基线胜率"（D8）。等接入沪深300 等指数数据后，作为独立变更加回（届时再扩展契约）。
2. ~~默认窗口长度~~ → **已实测确认为 20**（task 6.1，6 只标的 × 10/20/40）：旧实现受每股 Top-20 截断影响（10/20/40 → 17~20 / 9~17 / 4~12 条，40 根多数不足 10 条门槛）；取消截断后同口径复测为 600519 → 605/206/101 条、000001 → 605/193/125 条，三档样本都充足。仍然选 20：10 根窗口最短、最易匹配到泛化走势，40 根形态最特异但样本最少且对长期停牌更敏感；10 与 40 保留为预设，页面不标注推荐。
3. ~~是否限定同行业 / 是否排序加权~~ → **已确认不限定、也不加权**：行业只用于「同行业 vs 非同行业」的胜率分组对照，不进入 `score`、不改变顺序与门槛（见 D13）。
4. ~~是否支持图上自由框选区间~~ → **已确认本期不做**，使用 10/20/40 固定预设；任意长度窗口需要重采样或 DTW，与 D2 冲突。
7. ~~默认形状门槛~~ → **已实测确认为 0.9**：全市场命中量 480 258（0.6）/ 198 601（0.8）/ 11 639（0.9）/ 33（0.95）。0.6~0.8 只能算"走势同类"，0.9 才接近"几乎同形"；0.85 保留为页面"放宽"档，0.8 以下只适合本股范围。

仍未决：

5. ~~同行业加权的默认值 / 配额~~ → **随排序加权一起作废**（D13）。仍待 6.7 实测确认的是**分组口径默认值**：`primary` 与 `full` 下"同行业"组的样本量分别是多少、是否满足 ≥10 条门槛；若 `full` 长期不足，默认保持 `primary`，页面在切到 `full` 且样本不足时直接显示"样本不足"。

6. ~~全市场性能与主进程阻塞的责任边界~~ → **已判定**：在"零迁移 + 现算复权"约束下，全市场分钟级（实测 339 s）是数据体量决定的物理下限，原"≤ 5 s"目标作废（见 D7 的分层目标）。本变更的验收标准是"可完成 + 有进度 + 可取消 + 内存可控（404 MB）"，不承诺秒级。后续单独立项解决两件事：① 把扫描移出主进程（worker_threads / utilityProcess，含共享标志位取消）；② 序列预热或预聚合把全市场压到 1 分钟内。归档时以本条作为交接口径。

~~行业数据的落库边界~~ → **已落地**：`add-security-industry-data` 已归档，行业存于 `securities.industry`（东财 F10 `jbzl[0].EM2016` 三级全路径、当前值覆盖、无历史版本），本变更直接消费该列，不新增迁移、不新增同步任务。
