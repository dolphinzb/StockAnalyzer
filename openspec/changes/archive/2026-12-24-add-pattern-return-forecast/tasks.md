## 1. 共享特征与契约

- [x] 1.1 新增 `shared/analysis/forecastTypes.ts`：定义 `ForecastPrediction`（p10/p25/p50/p75/p90、median、mean、winRate、winRateDelta、`winRateFromQuantiles`、`quantilesMonotonicAdjusted`）、`ForecastUnavailable`、`ForecastResult`、`ForecastModelArtifact`（版本、特征名与顺序、维度、标准化均值/方差、五分位/均值/胜率 HEAD 参数、结构标识、`supportedWindowLengths`、训练区间与 `trainedUntil`、样本外摘要、训练期基线参考胜率）与模型版本常量、`FORECAST_FEATURE_DIM = 30`、`FORECAST_HORIZON = 10`
- [x] 1.2 新增 `shared/analysis/forecastFeatures.ts`：纯函数 `extractForecastFeatures(bars, window)` 输出 30 维**未标准化原值**，含形状 15 维（9 采样点 Z-normalized + 4 段斜率 + 窗口收益 + 最大回撤）、波动量价 4 维（日收益标准差、平均振幅、量比、平均收盘位置）、上下文 11 维（趋势/波动率/量能各 3 维 one-hot + 距 60 日高/低点各 1 维）；复用 `windowReturn`/`windowVolatility`/`classifyTrend`/`classifyVolatility`/`classifyVolume`；标准化不得写在该函数内；窗口前不足 20 根或收盘价非正/非有限时抛可读错误；不足 60 根时量比与高低点按可用区段兜底
- [x] 1.3 在 `shared/types/index.ts` 为 `PatternSimilarityResult` 增加可选 `forecast` 字段，保持向后兼容；不修改 `diagnostics` 必填结构，预测可用性说明统一走既有 `warnings`
- [x] 1.4 明确窗口长度覆盖策略：产物含 `supportedWindowLengths`（目标 {10,20,40}），`predictForecast` 接收 `windowLength` 并在不在列表时返回 `ForecastUnavailable`；在 `forecastTypes.ts` 中定义该不可用原因码
- [x] 1.5 在 `forecastFeatures.ts` 内固化 30 维特征名的常量数组（`FORECAST_FEATURE_NAMES`），供训练导出、产物校验与单测共用，禁止三处各写一份

## 2. 离线训练管线与模型产物

- [x] 2.1 新增 `scripts/train-pattern-return-model/export-data.mjs`：用 `better-sqlite3` 只读、按标的分批流式查询，按候选池口径（排除基金与北交所、保留退市、不按 ST 过滤）与前复权口径调用 `extractForecastFeatures` 导出特征与 10 日标签，输出 `float32` 二进制分片 + 元数据 JSON；对每个时间点按窗口长度 {10,20,40} 各生成一次样本；同一标的一交易日最多 1 个样本、同一交易日全市场按 `hash(stockCode)` 抽样至 ≤200 标的，保留全部交易日；按时间先后切分训练/验证/测试；日志打印候选池数、历史充足数、交集数、各年样本数、跳过计数
- [x] 2.2 新增 `scripts/train-pattern-return-model/train.py`：仅依赖 `torch`、`numpy` 与标准库，训练分位数回归（pinball loss，τ=0.1/0.25/0.5/0.75/0.9）、均值回归（L2）与胜率分类（BCE）；线性与浅层 MLP 均试验并按样本外 pinball loss 与覆盖率择优；输出模型 JSON（含结构与 `supportedWindowLengths`）与样本外评估报告
- [x] 2.3 评估实现按「周」时间块聚类/block bootstrap 估计区间，输出分位数 pinball loss、经验覆盖率、均值误差与相对无条件基线（沿用 `selectBaselineWindows` 口径）的胜率提升，**按窗口长度分组报告**；报告不含 p 值与「显著」措辞，标注前复权前视局限
- [x] 2.4 产出 `shared/analysis/model/pattern-return-forecast.v1.json`，校验特征名/顺序/维度/标准化参数/各 HEAD 参数完整；`supportedWindowLengths` 只保留样本外达标的长度
- [x] 2.5 评估通过后用冻结超参在「训练 + 验证 + 测试」全区间重训并覆盖产物，更新 `trainedUntil` 与训练区间；校验 `trainedUntil` 与数据最新交易日之差 ≤30 个自然日，评估报告保留原样本外区间标注
- [x] 2.6 新增 `scripts/copy-forecast-model.mjs`（仿 `scripts/copy-migrations.mjs`）把 `shared/analysis/model/*.json` 复制到 `dist-electron/shared/analysis/model/`，并把它加入 `package.json` 的 `build:electron`

## 3. 运行时推理与主进程集成

- [x] 3.1 新增 `shared/analysis/forecastModel.ts`：`loadForecastModel(artifact)` 校验版本/维度/特征名顺序/`supportedWindowLengths`；`predictForecast(model, features, windowLength)` 用产物均值/方差标准化、执行前向计算、按 τ 排序做分位数单调化、计算 `winRateFromQuantiles` 并在方向冲突或差值 >0.15 时把 `winRate`/`winRateDelta` 置为 `null`；任何校验失败返回 `ForecastUnavailable` 可读原因，不抛未捕获异常，不引入外部依赖
- [x] 3.2 在 `analysisWorker`/`electron/services/analysisService.ts` 中增加产物加载：worker 用 `fs.readFileSync(path.join(__dirname, '../../shared/analysis/model/pattern-return-forecast.v1.json'))` 读取一次并缓存在模块作用域，解析后交给 `loadForecastModel`；读取或解析失败按模型缺失降级
- [x] 3.3 在 `runPatternSimilarity` 聚合阶段之前调用 `extractForecastFeatures` + `predictForecast`，把结果写入 `PatternSimilarityResult.forecast`，不改变扫描、命中排序与统计
- [x] 3.4 `baselineWinRate` 取自本次检索 `baseline` 中 `horizon = 10` 的胜率，`winRateDelta = 预测胜率 − baselineWinRate`；`horizons` 不含 10 或 `baseline.available = false` 时 `winRateDelta = null`；不得使用产物内训练期基线常量作为页面数值
- [x] 3.5 在 `warnings` 中记录预测是否可用及原因（模型缺失/版本不符/窗口长度未训练/复权数据不足/前置历史不足降级/胜率内部不一致），预测失败时仅降级 `forecast`，检索与统计照常返回

## 4. 页面展示

- [x] 4.1 在 `src/views/PatternSimilarityView.vue` 结果区「当前形态」区块之后新增 10 日收益预测区块（默认展开、可折叠）：展示 p10/p25/p50/p75/p90、中位数、均值、胜率与胜率差，并展示模型版本与训练截止日
- [x] 4.2 该区块在模型不可用/窗口长度未训练/复权数据不足时显示明确不可用原因；胜率内部不一致时显示「胜率不可用（模型内部不一致）」并保留分位与均值；既有相似命中列表与统计保持不变且仍按 `score` 降序
- [x] 4.3 预测区块附近展示模型预测口径提示（基于历史形态特征训练、样本外时间切分评估、训练截止日、描述性统计、前复权含轻微前视、非投资建议），不出现「显著」「p 值」「跑赢市场」「超额收益」等措辞；历史相似样本区块（统计表/扇形图/条件分层）继续沿用原有「不出现预测概率、上涨概率」的文案口径
- [x] 4.4 同步更新 `src/stores/patternSimilarity.ts` 的结果类型与预测区块折叠状态接入九区块结构，默认展开「当前形态 / 10 日收益预测 / 周期统计 / 相似历史片段后续行情分布」

## 5. 测试与验证

- [x] 5.1 单测 `extractForecastFeatures`：固定窗口输出 30 维且数值稳定、特征名顺序与 `FORECAST_FEATURE_NAMES` 一致、特征只用窗口及之前数据、无效收盘价与历史不足抛错、窗口前不足 60 根时兜底值符合口径
- [x] 5.2 单测 `forecastModel`：按版本加载、同参数标准化后训练/推理特征一致、推理输出分位数与胜率、分位数交叉被单调化并标记、`p50` 与胜率方向冲突时 `winRate`/`winRateDelta` 为 `null`、模型缺失/损坏/版本不符/窗口长度未训练降级为 `ForecastUnavailable` 且不抛未捕获异常
- [x] 5.3 单测 `analysisService`：预测结果并入 `PatternSimilarityResult`、预测失败不影响命中与统计、`asOfDate` 截断生效、`baselineWinRate` 与 `baseline` 的 10 日桶一致、`horizons` 不含 10 时 `winRateDelta` 为 `null`、同参数结果可复现
- [x] 5.4 单测构建产物加载：在 `dist-electron` 布局下能按相对路径读到复制后的模型 JSON，缺失时返回可读降级
- [x] 5.5 运行离线训练脚本产出模型与评估报告，核对时间外切分、按周时间块区间、按窗口长度分组结果、`trainedUntil` 新鲜度、无 p 值与显著性措辞
- [x] 5.6 运行 `npm test` 与 `npm run typecheck`，修复本次改动引入的失败
- [x] 5.7 运行 `openspec validate add-pattern-return-forecast --json` 确认变更合规（实现完成并通过校验后再由用户明确指令决定是否归档）
