## Why

现有「形态相似」功能只回答「历史上哪些 K 线走势长得像」，再对这些命中样本做后续收益统计。但用户真正关心的是：当前这个形态出现后，未来 10 个交易日上涨的概率有多大、收益幅度的分布（分位数）如何。形状相似与「后续上涨」并不等价，纯无监督的形状匹配无法直接给出针对当前形态的预测。

库内已具备充足的历史数据（约 2034 万根前复权日 K、7765 只标的、1990-12-19 至 2026-12-22，前复权因子 100% 覆盖，近 10 年约 1300 万行），足以用监督式方法从历史形态与后续收益中学习「形态特征 → 10 日收益分布」的映射，并做严格的时间外样本验证。

## What Changes

- 新增监督式「10 日收益预测」能力：以形态窗口及其前置上下文抽取特征，预测未来 10 个交易日的收益分布（分位数 p10/p25/p50/p75/p90、中位数、均值）与胜率 `P(收益 > 0)`，并给出与无条件基线胜率之差。分位数输出前做单调化，胜率与分位数方向冲突时置为不可用而不强行输出。第一性指标为绝对方向（胜率、胜率差、绝对收益分布），不引入相对收益、超额或 alpha。
- 新增离线训练流程与模型产物：从行情库按统一口径构造「特征向量 + 10 日标签」样本，按时间切分训练与样本外验证，评估通过后用冻结超参全量重训并产出带版本号、训练截止日的模型文件；应用运行时纯函数加载模型并对当前形态推理，不引入重型运行时依赖。窗口长度 10/20/40 由单模型覆盖并在产物中声明支持列表，未训练的长度在运行时降级。
- 「形态相似」页面新增 10 日收益预测区块作为首要结论（「当前形态」之后、默认展开）；既有相似 K 线检索与命中统计保留，降级为解释该预测的历史证据，不删除也不改变其相似度算法与排序。
- 明确评估与口径约束：时间块（按周）切分与 bootstrap 评估、描述性指标、不输出 p 值或「显著」结论、严格以 `asOfDate` 前视隔离、基线胜率复用本次检索的 `baseline`（horizon = 10）且不使用模型产物内的训练期常量，并披露前复权因子的前视局限。历史相似样本区块与模型预测区块使用两套互不混用的文案口径。

## Capabilities

### New Capabilities
- `pattern-return-forecast`: 形态特征到未来 10 日收益分布与胜率的监督式预测、离线训练与样本外评估、模型产物格式与运行时推理、与无条件基线的对照及口径披露。

### Modified Capabilities
- `pattern-similarity-view`: 页面新增 10 日收益预测区块作为首要结论，既有相似命中列表与统计保留为解释证据，不移除既有检索与统计需求；同时以 MODIFIED 需求改写「结果页展示参数口径与统计免责说明」（历史样本口径与模型预测口径分列，解除主 spec 对「预测」措辞的全局禁令）与「结果区块可折叠与展开」（区块由八个扩为九个并调整默认展开集合）。

## Impact

- 新增共享纯函数模块：`shared/analysis/forecastFeatures.ts`（30 维原值特征抽取，训练与运行时共用）、`shared/analysis/forecastModel.ts`（模型校验、标准化与推理，含分位数单调化与胜率一致性校验）、`shared/analysis/forecastTypes.ts`（预测契约类型），以及模型产物 `shared/analysis/model/pattern-return-forecast.v1.json`。
- 新增离线训练脚本：`scripts/train-pattern-return-model/`（Node 侧用 `better-sqlite3` 流式导出 float32 特征与标签、Python + torch 训练分位数/均值/胜率 HEAD、输出模型 JSON 与样本外评估报告）；新增 `scripts/copy-forecast-model.mjs` 把产物复制进 `dist-electron` 并接入 `build:electron`（现有 `tsc` 不会复制 JSON）。
- 主进程：仅在 `electron/services/analysisService.ts` 聚合阶段与 `analysisWorker` 内增加模型读取与推理，`shared/types/index.ts` 扩展结果契约（新增可选 `forecast`，不修改 `diagnostics` 必填结构，降级说明走既有 `warnings`）。不新增 IPC 通道，不改 `electron/index.ts` / `preload/index.ts` / `electron/ipcValidation.ts`。
- 前端：`src/views/PatternSimilarityView.vue`、`src/stores/patternSimilarity.ts` 新增预测区块与展示，结果区块由八个扩为九个并调整默认展开集合；其余 K 线、自选股、告警等模块不受影响。
- 训练环境：Python 侧 `numpy 2.5.3`、`torch 2.13.0+cpu` 可用；`scipy 1.11.4` / `sklearn` / `lightgbm` 因与 numpy 2 不兼容而不可用、`pandas` 缺失，训练实现仅依赖 torch 与标准库，不新增应用运行时依赖。
- 测试：特征抽取（30 维、只用窗口及之前）、模型推理（单调化、胜率一致性、窗口长度降级）、样本外评估口径、前视隔离、基线复用一致性、产物在 `dist-electron` 下的加载、页面九区块与降级相关单测补充。
