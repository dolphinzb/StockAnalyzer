## 1. 类型契约与数据准备

- [x] 1.1 在 `shared/types/index.ts` 新增 `PatternSimilarityRequest`、`SimilarityHit`、`ForwardReturnSummary`、`BaselineStats`、`BaselineComparison`、`PatternSimilarityResult`、`SimilarityScope`、`TrendBucket`、`VolatilityBucket`、`VolumeBucket`、`IndustryMatchLevel`、`PatternSimilarityProgress` 类型（`SimilarityHit` 含 `isSt`、`industry`、`sameIndustry`、`rankScore`；请求含 `industryBoost` / `industryWeight` / `industryMatchLevel`），并在 `Window` 声明区追加 `analysisAPI`
- [x] 1.2 在主进程确认 `readAdjustedDaily` 返回的序列可直接按 `tradeDate` 升序使用；新增只读函数按 `scope` 枚举候选标的：只排除 `isFund()` 为真与 `exchange = 'BJ'`，**不按 ST 名称过滤**，保留 `is_active = 0` 的退市标的，返回两类排除计数（`excludedFund` / `excludedBj`），移除 `excludedSt`；不新增表、不新增迁移
- [x] 1.3 实现候选池等权日收益的扫描内累计：逐股扫描时按 `trade_date` 累加涨跌幅与家数，供市场环境分档使用；**不构建、不缓存、不输出超额基准**，不新增全表聚合查询
- [x] 1.4 复用 `marketRepository.listSecurities` 读取 `industry`（不新增查询、不新增列）；在 `shared/utils/securities.ts` 新增纯函数 `primaryIndustry(industry)`（按 `-` 取首段，空值返回 `null`）与 `isSameIndustry(a, b, level)`（任一侧为 `null` 返回 `false`，不做模糊/包含匹配）

## 2. 相似度算法库 `shared/analysis/similarity.ts`

- [x] 2.1 实现窗口归一化 `normalizeWindow(closes)`（按首项归一）与输入校验（长度不足/含 NaN/含非正价格时抛可读错误）
- [x] 2.2 实现 `pearson(a, b)`（含零方差保护，返回 `0` 而非 NaN）
- [x] 2.3 实现 `shapeSimilarity`、`amplitudeSimilarity`、`volatilitySimilarity` 与组合 `scoreSimilarity`，保证 `score ∈ [0,1]`
- [x] 2.4 实现候选窗口枚举 `enumerateCandidateWindows(bars, windowLength, maxHorizon, asOfDate, rangeStart)`，落实 D5 的 5 条合法性约束
- [x] 2.5 实现重叠去重 `dedupeOverlappingHits(hits, overlapRatio = 0.5)`，落实 D6 的贪心 NMS
- [x] 2.6 实现 Top-K 截断与截断标记
- [x] 2.7 补单测：归一化、Pearson 边界、零方差、形状门槛剔除、重叠去重、长期停牌窗口剔除、后续行情不足剔除、asOfDate 截断
- [x] 2.8 移除 `rankScore`，实现稳定排序 `sortHits(hits)`：`score` 降序 → 窗口结束日期升序 → 标的代码升序；顺序不受行业标记影响
- [x] 2.9 补单测：同分稳定排序；行业标记不同但 `score` 相同/不同时顺序完全由 `score` 决定；`score` 与 `shapeSimilarity` 不受分组影响

## 3. 统计引擎 `shared/analysis/forwardReturn.ts` 与 `shared/analysis/context.ts`

- [x] 3.1 实现 `forwardReturns(bars, endIndex, horizons)`：按 bar 前进的累计收益，含数据不足时该周期的 `null` 处理
- [x] 3.2 实现路径指标 `mfeMae(bars, endIndex, maxHorizon)`：最大有利/不利偏移及出现时点
- [x] 3.3 实现单周期汇总 `summarize(values)`：`sampleSize/mean/median/winRate/p10/p25/p75/p90`，并保证分位数单调
- [x] 3.4 移除超额相关实现与字段：删除 `excessMean` / `excessReturns` / `benchmarks` 及对应汇总逻辑，确认统计结果只含收益分布、胜率、基线对照与分层
- [x] 3.5 实现随机窗口基线累计 `collectBaselineWindows(bars, windowLength, maxHorizon, asOfDate)`：按标的派生的固定步长确定性等距抽样，每只标的最多 `perStockCap = 50` 个窗口，不使用随机数
- [x] 3.6 实现基线对照 `compareToBaseline(hitStats, baselineStats)`：输出基线中位数、命中中位数、中位数差、胜率差与基线经验百分位；基线样本 < 100 时置 `available = false`
- [x] 3.7 在 `context.ts` 实现 `classifyTrend`（MA20 斜率 + 60 日累计涨幅）、`classifyVolatility`、`classifyVolume`、`classifyMarketRegime`（市场环境改为消费 1.3 累计出的候选池等权累计收益，而非超额基准），全部为纯函数
- [x] 3.8 实现分层聚合 `aggregateByCondition(hits, dimension)`，桶内样本 < 10 时输出 `insufficientSample = true` 且不填结论指标
- [x] 3.9 实现后续路径降采样 `downsamplePath(bars, startIndex, horizon, points = 20)`
- [x] 3.10 补单测：交易日前进语义、除权区间收益、分位数单调、MFE/MAE 时序关系、样本门槛、分档边界、基线抽样可复现、基线百分位、基线样本不足

## 4. 主进程检索服务与 IPC 通路

- [x] 4.1 新建 `electron/services/analysisService.ts`：实现 `runPatternSimilarity(request, onProgress, shouldCancel)`，逐股流式扫描、每股 Top-N 截断、汇总排序去重、统计聚合，并在同一次遍历中顺带累计随机窗口基线
- [x] 4.2 实现问题诊断收集：`scannedStocks`、`scannedWindows`、`excludedNoFactor`、`excludedInsufficientHistory`、`baselineSamples`、`hitsSameIndustry`、`hitsOtherIndustry`、`hitsMissingIndustry`、`elapsedMs`、`truncated`
- [x] 4.3 实现进度推送（每 N 只或每 500ms 节流）与取消检查点，保证取消后返回已完成部分
- [x] 4.4 在 `electron/ipcValidation.ts` 的 `SCHEMAS` 新增 `patternSimilarityRequest`：标的代码格式、`windowLength` 允许集、`scope` 枚举、门槛 `[0,1]`、`topK` 上限、`horizons` 上限与正整数校验、`industryBoost` 布尔、`industryWeight` 区间 `[0,1]`、`industryMatchLevel` 枚举
- [x] 4.5 在 `electron/index.ts` 用 `handleValidated` 注册 `analysis:pattern-similarity:run` 与 `analysis:pattern-similarity:cancel`，并实现 `analysis:pattern-similarity:progress` 事件下发
- [x] 4.6 在 `preload/index.ts` 新增 `analysisAPI`（`runPatternSimilarity` / `cancel` / `onProgress` / `offProgress`）并 `exposeInMainWorld`
- [x] 4.7 补集成测试：请求校验拒绝、单股范围只返回自身、取消后 `truncated = true`、进度事件单调、同参数两次调用的基线样本完全一致
- [x] 4.8 在服务内接入行业分组：扫描前构建 `code → industry` 映射并解析当前标的行业；命中写入 `industry` / `industryPeer`；当前标的无行业时全部 `industryPeer = false` 并追加告警；排序与截断只按 `score`
- [x] 4.9 补集成测试：顺序只由 `score` 决定（行业标记不改变顺序）、`industryPeer` 分组计数正确、当前标的无行业时告警且全为非同行业、`scope = 'stock'` 时非同行业组为 0
- [x] 4.10 实现分页读取 `analysis:pattern-similarity:hits`：缓存最近一次检索的全量命中与 resolved request，按偏移返回明细并在页内按需生成路径（`readPatternSimilarityHits`）
- [x] 4.11 服务层收尾：移除基准构建与超额计算（含 `buildBenchmarkSeries` / `readMarketEqualWeightDaily` / 缓存与告警），改用扫描内累计的等权日收益驱动 `marketRegime`；诊断信息移除 `excludedSt`

## 5. 页面与可视化

- [x] 5.1 新建 `src/stores/patternSimilarity.ts`：管理请求参数、结果、进度、取消状态、当前选中命中
- [x] 5.2 扩展 `src/composables/useKlineChart.ts`：新增区间高亮方法（形态窗口与后续区间用两种样式），复用既有绘制层与 `scrollToIndex`
- [x] 5.3 新建 `src/components/SimilarityFanChart.vue`：手写 Canvas 绘制 p10/p25/p50/p75/p90 扇形带、基线 `p25~p75` 虚线带、实际走势虚线、横轴为所选周期
- [x] 5.4 新建 `src/views/PatternSimilarityView.vue`：参数区（标的/窗口/范围/门槛/条数/周期、行业分组口径）、开始检索、进度与取消、当前形态图、命中列表（含"当前 ST"、"同行业/行业缺失"标签，不含排名分）、片段预览、扇形图、统计表**以胜率/基线胜率/胜率差为主列**、移除超额列、「同行业 vs 非同行业」对照表（样本数/胜率/Wilson 区间/胜率差）、「vs 随机基线」对照列组、分层折叠分区（趋势/波动率/量能/市场环境）、参数与口径说明（含"未按历史 ST 状态过滤"、"本期不提供超额"、行业只用于分组不参与排序、样本非独立提示）
- [x] 5.5 命中行点击加载片段预览并高亮形态窗口与后续区间；切换行时清空上一个标的高亮
- [x] 5.6 注册路由 `/pattern-similarity` 与侧边栏「形态相似」菜单项
- [x] 5.8 命中列表默认不截断：首屏 50 条 + 「加载更多」按页追加到命中总数，显示"已加载 X / N 条"；仅显式 `topK>0` 时提示"已截断"
- [x] 5.7 落实文案规范：不出现"预测概率""上涨概率"，扇形图不标注为"预测区间"；页面不出现超额列/市场基准/"跑赢市场"，口径说明写明"未扣除大盘涨跌、胜率为历史样本占比"

## 6. 参数标定与验证

- [x] 6.1 用 `scope = 'stock'` 对 5~10 只标的分别跑窗口 10/20/40，记录样本量与命中质量，确定默认窗口长度并回写 design 的 Open Question 1（实测 6 只标的：窗口 10 → 17~20 条、窗口 20 → 9~17 条、窗口 40 → 4~12 条，多数 < 10 条门槛；默认确认为 20）
- [x] 6.2 对比"含退市样本"与"仅 `is_active=1`"两种候选池的统计差异，确定 `includeInactive` 默认值与文案（实测：命中 12 519 vs 11 625（−7.1%）、扫描 5563 vs 5224 只；T+5 胜率 49.509% vs 49.514%，中位数同为 0，均值 0.935% vs 0.899%，胜率差 +1.150 vs +1.128 pp → 退市样本只影响数量、基本不改变结论，默认保持 `true`，口径说明标注"含退市标的"）
- [x] 6.3 实测全市场耗时与内存峰值并修正预算口径（默认参数：门槛 0.9 + 不截断 + 候选池含 ST + 无基准构建 → 12 519 条命中、扫描 5563 只 / 1730 万窗口、339 s（冷）/ 158 s（热）、RSS 峰值 404 MB、基线 273 104 条可用、T+5 胜率 49.5% vs 基线差 +1.15 pp、市场环境 strong 6272 / weak 6247）。结论：原 5 s 目标在零迁移约束下不成立（99% 时间在逐股读库），已改为分层目标（D7）；补救（worker 化、序列预热）移交 OQ6 的后续变更
- [x] 6.4 跑 `npm run typecheck`、`npm run test`，确认无新增类型错误与回归失败
- [x] 6.5 在应用内做一次端到端走查：单股检索、全市场检索、取消、命中联动、扇形图、基线虚线带与对照列、样本不足提示、基线不可用提示、"当前 ST"标签、"同行业"标签与加权开关对比
- [x] 6.6 （已作废）原计划统计 ST 近似过滤的影响；现决定**不按 ST 过滤**，改为在口径说明中披露"未按历史 ST 状态过滤"。实测参考：若按当前名称过滤会排除 313 只（4.0%），且同时误删其干净历史、漏掉摘帽标的的 ST 时期，故不做
- [x] 6.7 标定行业分组口径（实测默认门槛 0.9、600519）：`primary` 同行业 356 条 / 其余 12 163 条，胜率差 T+1 +1.58 pp ~ T+20 −0.51 pp，区间约 ±5 pp；`full` 同行业 98 条 / 其余 12 421 条，胜率差 +0.24~+4.66 pp，区间约 ±9 pp。两组区间大幅重叠、无可宣称的显著差异 → 默认取 `primary`（样本更足、区间更窄），`full` 保留为收紧口径选项。排序加权已删除，不再标定 `industryWeight`
