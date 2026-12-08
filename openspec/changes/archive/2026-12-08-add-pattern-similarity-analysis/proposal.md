## Why

项目已具备 32 种经典蜡烛图形态检测（`candlestick-pattern-recognition`），但经典形态是固定 1~3 根的几何规则，只能回答"这根/这几根是不是锤子线、黄昏星"，无法回答用户真正的问题：**"当前这一段走势，在历史上像谁？那些像它的时刻之后，行情怎么走？"**

本变更引入"形态相似性检索 + 后续走势统计"能力：把最近一段日线窗口当作一条可比较的形状曲线，在历史中检索相似片段，并对这些片段之后的行情做事件研究式统计，输出条件分布（而非单一预测值），为"该股后续可能怎么走"提供历史参照。

## What Changes

- **默认候选池口径**：只保留 A 股普通股 —— 排除场内基金（ETF/LOF）与北交所，保留退市标的以缓解幸存者偏差；**不按 ST 过滤**（库内只有当前名称、无历史 ST 状态，按名称过滤会误删当前 ST 标的的正常历史、又漏掉已摘帽标的的 ST 时期，反而引入选择偏差），命中样本打 `isSt` 标签并在口径说明中披露"未按历史 ST 状态过滤"（详见 design D4a）。
- **同行业分组对照**：消费已落库的 `securities.industry`（东财 F10 三级全路径），把命中按 `industryPeer` 分为同行业 / 非同行业两组，逐周期给出样本数、胜率与 Wilson 95% 区间及胜率差，回答"同形态在同行与非同行中上涨占比是否不同"。行业 MUST NOT 参与排序、MUST NOT 进入 `score`、MUST NOT 绕过形状门槛；不输出 p 值，样本相关性在页面明示（详见 design D13）。
- **新增** `shared/analysis/similarity.ts`（纯函数）：窗口表示与归一化（复权收盘价按窗口首日归一）、形状相似度（Pearson）、幅度与波动率惩罚项、候选窗口合法性约束、重叠样本去重（NMS）、Top-K 排序。
- **新增** `shared/analysis/forwardReturn.ts`（纯函数）：命中片段在 T+1/3/5/10/20 的累计收益、胜率、分位数（10/25/50/75/90）、最大有利偏移（MFE）/最大不利偏移（MAE）及其出现时点、路径形态分类，以及全体合法窗口的随机基线对照（基线百分位、中位数差、胜率差）。**胜率与基线胜率之差是第一性指标**，用于回答"该形态后上涨占比是否更高"；本期不做超额收益与市场基准。
- **新增** `shared/analysis/context.ts`（纯函数）：形态上下文特征抽取与分档（前置趋势、波动率、量能、市场环境），用于对命中样本做条件分层统计。
- **新增** `electron/services/analysisService.ts`：主进程批量检索服务，支持 `scope = 'stock' | 'market'`，逐股流式扫描，按批发送进度事件，结果只保留阈值内的候选，避免全量驻留内存。
- **新增** IPC 通路 `analysis:pattern-similarity`（发起检索）、`analysis:pattern-similarity:progress`（进度事件），配套 preload `analysisAPI`、`ipcValidation` schema、`shared/types` 契约。
- **新增** `PatternSimilarityView` 页面（含 store、扇形图组件）：形态窗口选择、检索范围与阈值控制、命中列表、K 线图联动高亮、后续走势分位数扇形图与条件分层统计表。
- **扩展** `useKlineChart`：新增窗口区间高亮绘制方法，用于在图上标出"当前形态窗口"与"每个命中片段"，复用既有 `scrollToIndex` 与标记层。
- **复用**（不修改契约）：`marketRepository.readAdjustedDaily`（前复权日线）、`shared/indicators/*`、`KlineChartPanel`、`handleValidated`。

> 本变更不修改任何现有 capability 的 REQUIREMENTS。相似性检索用**前复权**序列计算：前复权与后复权仅相差一个常数比例因子，窗口归一化后形状完全等价，因此无需扩展 `KlineData.adjustType`；只需保证候选样本不是不复权数据（不复权会在除权日造出假跳空）。

## Capabilities

### New Capabilities

- `pattern-similarity-search`: 定义"最近 N 根 K 线"的形状表示、相似度度量、候选窗口合法性（后续行情完整、不与当前窗口重叠）、重叠样本去重、检索范围（本股历史 / 全市场）、Top-K 与相似度阈值语义，以及同行业命中在排序中的加权规则（不改变相似度与门槛）。
- `pattern-forward-return-stats`: 定义命中片段后续行情的统计口径，包括多周期收益、分布分位数、胜率与基线胜率差、MFE/MAE、按趋势/波动率/量能/市场环境分层，以及样本量门槛与"不给结论"的规则；明确不计算超额收益与市场基准。
- `pattern-similarity-view`: 定义页面交互、命中结果的展示字段、K 线图联动高亮、后续走势分位数扇形图、条件分层统计表、样本不足时的提示。

### Modified Capabilities

（无。既有 `candlestick-pattern-recognition`、`market-kline-query`、`kline-chart-panel` 的 REQUIREMENTS 均不变，新能力只复用其数据与渲染通路。）

## Impact

- **新增目录**：`shared/analysis/`、`tests/unit/analysis/`。
- **新增文件**：`shared/analysis/{similarity,forwardReturn,context}.ts`、`electron/services/analysisService.ts`、`src/views/PatternSimilarityView.vue`、`src/stores/patternSimilarity.ts`、`src/components/SimilarityFanChart.vue`。
- **扩展文件**：`shared/types/index.ts`（新增 `Similarity*` / `ForwardReturn*` 类型与 Window 声明）、`shared/utils/securities.ts`（新增一级行业解析与同行业判定纯函数）、`preload/index.ts`（新增 `analysisAPI`）、`electron/index.ts`（注册 IPC handler）、`electron/ipcValidation.ts`（新增 schema）、`src/composables/useKlineChart.ts`（新增区间高亮）、`src/components/SideNav.vue` 与路由配置（新增入口）。
- **依赖**：无新增第三方依赖；图表延续手写 Canvas，与现有体系一致。
- **运行时**：单股检索实测 43~106 ms；全市场实测 **339 s / 404 MB / 12 519 条命中**（默认门槛 0.9、不截断、含 ST、无基准构建）。原设定的"≤ 5 s"不成立：99% 时间在逐股读库而非打分，6.2 GB 库的现算复权在零迁移约束下就是分钟级（见 design D7 的分层目标）。当前同步运行在主进程、会阻塞窗口与取消，已记录为后续性能变更（worker + 序列预热）。不含新表、不含新迁移。
- **非目标（本期不做）**：DTW/动态时间规整、形态特征持久化与倒排索引、周线/月线相似性、分钟级、把统计结果反向用于自动交易、机器学习模型训练、**超额收益与市场基准（含沪深300 指数基准）**、按历史 ST 状态过滤、行业与相似度融合打分（行业只作用于排序）、行业历史归属还原、图上自由框选区间。
