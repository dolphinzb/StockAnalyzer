# 计划：形态 10 日收益预测（B2）

## 1. 背景与目标
- 关联 proposal：`openspec/changes/add-pattern-return-forecast/proposal.md`
- 业务问题：现有「形态相似」只找形状相似的历史并做事后统计，不能直接回答「当前形态之后 10 日上涨概率与收益分布如何」。
- 用户场景：用户在「形态相似」页选中标的，除查看历史相似命中外，首先看到针对当前形态的 10 日收益分位数与胜率（含与无条件基线胜率之差）。
- 成功标准：10 日收益分位数（p10/p25/p50/p75/p90）、中位数、均值、胜率与胜率差可复现地输出；训练与推理共享特征（标准化参数只来自产物）；按时间外样本与按周时间块评估，评估通过后全量重训发布；绝对方向口径、无相对收益/p 值；模型缺失或窗口长度未训练时安全降级且不影响检索。
- 不在范围内：相对收益/超额/alpha、在线训练、多周期模型、改动相似度权重与排序、数据库迁移。

## 2. 现状与约束
- 当前系统行为：`runPatternSimilarity` 在 worker 中全市场扫窗计算 `score`，按形状门槛过滤 + NMS 去重，输出命中与 `ForwardReturnSummary`、`BaselineComparison`、`IndustryPeerComparison`（`electron/services/analysisService.ts`、`shared/analysis/forwardReturn.ts`、`shared/analysis/context.ts`）。
- 现有模块/接口/数据表：`shared/analysis/similarity.ts`、`shared/analysis/forwardReturn.ts`、`shared/types/index.ts`（1871–1921 行 `PatternSimilarityResult`，含必填 `diagnostics` 与 `warnings`）、`~/.stockanalyzer/market_data.db`（6.05 GB）的 `kline_daily_raw` / `adjust_factors` / `securities`。
- 技术约束：主进程与渲染进程共用 `shared/analysis` 纯函数；`preload` 受 sandbox 限制只 `import type`；Electron 运行时不引入 Python/ML 框架；`tsconfig.node.json` 未开 `resolveJsonModule`，`tsc` 不复制 `.json` 到 `dist-electron`。
- 合规/安全/性能约束：不输出 p 值与「显著」措辞；不输出超额/基准；严格 `asOfDate` 前视隔离（`analysisService.ts` 第 112 行 `truncateToAsOf`）；确定性可复现。
- 依赖系统：Node 侧 `better-sqlite3` 已可用；Python 侧 `numpy 2.5.3`、`torch 2.13.0+cpu` 可用；`scipy` 二进制不兼容、`sklearn`/`lightgbm`/`pandas` 不可用。

## 3. 总体架构
- 架构风格：离线训练管线 + 运行时纯函数推理，预测结果并入既有检索结果返回。
- 模块划分：`forecastFeatures.ts`（共享特征，30 维原值）、`forecastModel.ts`（模型校验与推理，含标准化与后处理）、`forecastTypes.ts`（契约）、`scripts/train-pattern-return-model/`（离线训练）、`scripts/copy-forecast-model.mjs`（产物入包）、`analysisService.ts`（集成）、`PatternSimilarityView.vue`/`patternSimilarity.ts`（展示）。
- 与现有系统的边界：复用 `similarity.ts` 的窗口合法性、`forwardReturn.ts` 的标签与基线抽样、`context.ts` 的分档；不改动相似度打分与命中排序；不新增 IPC 通道，不改 `preload` / `ipcValidation`。
- 关键数据流：`market_data.db` →（Node 侧 better-sqlite3 流式导出 float32 特征 + 标签）→ 训练脚本（torch）→ 模型 JSON → 构建复制到 `dist-electron/shared/analysis/model/` → worker 内 `fs` 读取 → 纯函数推理 → `PatternSimilarityResult.forecast` → 页面预测区块。
- 关键调用链：`PatternSimilarityView` → `runPatternSimilarity` → worker（`analysisWorker`）→ `analysisService` → `forecastModel.predict` → 结果回传。

## 4. 模块设计
### 4.1 forecastFeatures.ts（共享特征抽取）
- 职责：从 `SimilarityBar[]` 与窗口区间抽取固定 30 维**未标准化原值**，供训练与推理共用。
- 输入：`bars: readonly SimilarityBar[]`、`window: CandidateWindow`。
- 输出：`number[]`（长度 30，顺序固定；与产物 `featureNames` 一一对应）。
- 依赖：`similarity.ts` 的 `windowReturn`/`windowVolatility`、`context.ts` 的 `classifyTrend`/`classifyVolatility`/`classifyVolume`。
- 状态变化：无（纯函数，不含标准化参数）。
- 异常处理：窗口内收盘价非正/非有限、窗口前历史不足 20 根时抛出可读错误；窗口前 20~59 根时按可用区段兜底并由调用方写 `warnings`。

### 4.2 scripts/train-pattern-return-model/（离线训练）
- 职责：Node 侧读库并调用 `forecastFeatures` 导出特征矩阵与 10 日标签；Python + torch 训练分位数/均值/胜率 HEAD；输出模型 JSON 与样本外评估报告。
- 输入：`market_data.db`（只读，better-sqlite3 分批流式查询）、时间切分参数、窗口长度集合 {10,20,40}。
- 输出：`shared/analysis/model/pattern-return-forecast.v1.json`、`scripts/train-pattern-return-model/eval-report.json`、中间特征分片（`float32` 二进制 + 元数据 JSON）。
- 依赖：Node 侧复用 `shared/analysis`；Python 侧仅 `torch`、`numpy` 与标准库。
- 异常处理：复权因子缺失/历史不足标的跳过并记录计数；训练不收敛或样本外不达标时报告但不自动发布；导出日志必须打印候选池数、历史充足数、交集数、各年样本数与跳过计数。

### 4.3 forecastModel.ts（运行时推理）
- 职责：校验产物（版本、维度、特征名顺序、`supportedWindowLengths`），用产物均值/方差标准化原值特征，执行前向计算，做分位数单调化与胜率一致性校验。
- 输入：已解析的产物对象、`number[]`（30 维原值特征）、`windowLength`。
- 输出：`{ p10, p25, p50, p75, p90, median, mean, winRate, baselineWinRate, winRateDelta, modelVersion, trainedUntil }` 或不可用标记。
- 依赖：无外部依赖，纯函数、无 IO。
- 异常处理：产物缺失/版本不符/维度或特征名不匹配/窗口长度未训练时返回不可用原因，不抛未捕获异常。

### 4.4 模型产物加载
- 职责：worker 内用 `fs.readFileSync` 读取 `dist-electron/shared/analysis/model/pattern-return-forecast.v1.json`（路径相对 `__dirname`），解析后交给 `loadForecastModel`；读取失败按「模型产物缺失」降级。
- 依赖：`scripts/copy-forecast-model.mjs` 在 `build:electron` 中把 `shared/analysis/model/*.json` 复制到 `dist-electron/shared/analysis/model/`；`electron-builder` 的 `files` 已含 `dist-electron/**/*`。

### 4.5 集成与展示
- 职责：把预测结果并入 `PatternSimilarityResult.forecast`，页面在「当前形态」之后渲染预测区块、口径提示与不可用原因；`warnings` 追加模型不可用/降级说明；`diagnostics` 结构不改。
- 依赖：`analysisService.ts`、`shared/types/index.ts`、`src/views/PatternSimilarityView.vue`、`src/stores/patternSimilarity.ts`。
- 基线 sourced from 本次检索：`baselineWinRate` 取 `baseline` 中 `horizon = 10` 的胜率；缺该周期或基线不可用时 `winRateDelta = null`。

## 5. 数据设计
- 新增/修改表：无（不改动数据库结构）。
- 新增文件：`shared/analysis/model/pattern-return-forecast.v1.json`（KB~MB 级 JSON，含版本、特征名与顺序、维度、标准化均值/方差、五分位/均值/胜率 HEAD 参数、结构标识、`supportedWindowLengths`、训练区间与 `trainedUntil`、样本外摘要、训练期基线参考胜率）。
- 数据生命周期：随应用打包发布；版本升级时替换模型文件并保持向后兼容校验。
- 迁移方案：无数据库迁移；旧结果无 `forecast` 字段时页面仅展示既有相似命中，预测区块显示不可用。

## 6. 接口设计
### 6.1 内部接口
- `extractForecastFeatures(bars, window): number[]` —— 训练与推理共用，30 维原值。
- `loadForecastModel(artifact): ForecastModel | ForecastUnavailable` —— 产物校验。
- `predictForecast(model, features, windowLength): ForecastPrediction | ForecastUnavailable` —— 纯函数推理（含标准化、单调化、一致性校验）。
- `PatternSimilarityResult.forecast?: ForecastResult` —— 并入既有检索结果；可选/不可用时不阻断检索。
- 视图区块通过 `store.result.forecast` 读取，无新增 IPC 通道。

### 6.2 外部接口
- 无。

## 7. 关键流程
- 正常流程：用户发起检索 → worker 计算当前形态 30 维特征 → 读取产物并推理 → 取本次检索 `baseline` 的 10 日桶计算胜率差 → 输出 10 日分位数/均值/胜率 → 页面在「当前形态」之后展示预测、下方展示相似命中与统计。
- 异常流程：模型缺失/版本不符/窗口长度未训练/复权数据不足 → `forecast.unavailable` 带原因 + `warnings` 记录，预测区块显示原因，检索照常完成。
- 胜率异常流程：分位数与胜率方向冲突 → `winRate`/`winRateDelta` 为 `null`，分位与均值照常展示。
- 时序说明：预测在聚合阶段之前完成（仅需当前窗口与产物），不增加全市场扫描。
- 状态机说明：无新增状态机。

## 8. 非功能设计
- 性能目标：单次推理 O(特征维度 × 隐藏层)，毫秒级；产物读取每次 worker 一次；全市场扫描耗时与现有一致。
- 可靠性：模型缺失/损坏优雅降级；训练/推理特征单测保证一致；分位数单调化与胜率一致性校验有单测。
- 可观测性：`forecast` 附模型版本、训练截止日与样本外摘要；`warnings` 记录降级原因。
- 安全设计：只读行情库；模型 JSON 仅含数值参数、不执行代码。
- 兼容性：向后兼容既有 `PatternSimilarityResult` 与页面；不改 `diagnostics` 与 IPC 契约。

## 9. 风险与取舍
- 已确认决策：B2 预测范式、10 日单周期、分位数+均值+胜率、窗口长度 10/20/40 单模型覆盖、离线训练、绝对方向口径、保留既有检索、基线复用本次检索结果。
- 待确认问题：训练/验证/测试时间边界、线性 vs 浅层 MLP 模型容量、v1 是否含条件分层预测。
- 风险及缓解：约 500 个独立周块易过拟合 → 小模型+正则+样本外择优；前复权轻微前视 → 口径披露；numpy 2 依赖冲突 → 仅用 torch；JSON 入包丢失 → 复制脚本 + worker 内加载单测；发布模型过期 → 全量重训 + `trainedUntil` 校验。
- 回滚方案：移除模型产物即降级预测区块，检索功能不受影响。

## 10. 与 OpenSpec 工件的对应关系
- proposal 中的范围：B2 预测能力、离线训练、页面首要区块、口径约束 → 分别落到 `pattern-return-forecast` 与 `pattern-similarity-view` 两份 spec delta。
- specs 中的场景：`pattern-return-forecast` 的 8 条需求由 `forecastFeatures.ts`、`forecastModel.ts`、训练脚本与 `analysisService` 集成实现；`pattern-similarity-view` 的 2 条新增需求 + 2 条 MODIFIED 需求由 `PatternSimilarityView.vue`/store 实现（MODIFIED 用于替换主 spec 中「禁止预测措辞」与「八区块折叠」的旧口径）。
- design.md 中的关键决策：分位数+均值+胜率、单调化与一致性、torch 离线+纯 JSON 推理+复制入包、30 维共享特征、窗口长度覆盖、时间块评估+全量重训、float32 流式导出、基线复用、前视隔离，分别展开为第 1–9 节。
- tasks.md 中的任务：按「特征与契约 → 离线训练与模型产物 → 运行时推理与集成 → 页面 → 测试与校验」顺序对应模块实现。
