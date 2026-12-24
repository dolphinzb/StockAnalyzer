## Context

现有「形态相似」功能（`shared/analysis/similarity.ts`、`electron/services/analysisService.ts`）以无监督形状匹配为核心：`0.7 × shape + 0.2 × amplitude + 0.1 × volatility`，形状项 ≥ 0.9 作硬门槛，全市场滑窗扫描后按 `score` 降序返回命中并统计后续收益分布。命中统计已具备胜率、胜率差、分位数、MFE/MAE 与基线对照（`shared/analysis/forwardReturn.ts`、`shared/analysis/context.ts`），但这些都是「对相似命中的事后描述」，不是「针对当前形态的预测」。

数据核查结论（只读查 `~/.stockanalyzer/market_data.db`，文件 6.05 GB，最后写入 2026-12-22）：
- `kline_daily_raw` / `adjust_factors` 各 20,346,054 行、7,765 只标的，覆盖 1990-12-19 ~ 2026-12-22；`qfq_factor` 无 NULL/≤0 异常，复权因子 100% 覆盖。
- 全库候选池（排除场内基金与北交所）约 5,563 只；全库历史充足标的（≥1000 根 6,009 只 + 250–999 根 1,226 只）合计 7,235 只 —— 该数字统计的是全库含基金/北交所的标的，**不能直接当训练池**。训练池 MUST 定义为「候选池 ∩ 历史充足」，具体条数以导出脚本打印的实测计数为准，导出日志需同时给出两个口径的计数与交集。
- 近 10 年（2017–2026）约 1,300 万行日 K；若按「每标的每交易日一个 10 日标签样本」理论约 1,000 万样本，但同日全市场共振，独立信息量约 2,400 个交易日（按周聚类约 500 块）。
- 训练环境（实测）：Python 3.12.2、`numpy 2.5.3`、`torch 2.13.0+cpu` 可用；`scipy` 导入即报 `numpy.dtype size changed` 二进制不兼容，`pandas` 缺失，`sklearn` / `lightgbm` 同理不可用。

用户已确认方向：走 B2（直接做预测模型），优先 10 日，预测收益幅度/分位数，接受离线训练流程。

## Goals / Non-Goals

**Goals:**
- 对当前形态输出未来 10 个交易日的绝对收益分位数、中位数、均值、胜率及与无条件基线胜率之差。
- 训练与推理共享同一套特征抽取纯函数，标准化参数只存在于模型产物中，杜绝特征漂移。
- 严格按时间切分与按周时间块评估，输出描述性指标，样本外验证后再用冻结超参全量重训并随应用发布。
- 保留既有相似检索与统计，预测区块作为首要结论，相似命中作为解释证据。

**Non-Goals:**
- 不引入相对收益、超额收益、市场基准或 alpha 概念，不输出 p 值或显著性结论。
- 不改动 `pattern-similarity-search` 的相似度权重与形状硬门槛，不改变命中排序。
- 不在 Electron 运行时引入 Python 或训练框架，不做在线/增量训练。
- 不承诺预测精度下限或投资建议；本次先交付 10 日单周期模型与离线训练管线，多周期扩展留待后续。

## Decisions

### 1. 预测范式：分位数回归 + 均值回归 + 胜率分类

用户要「收益幅度/分位数」，因此模型主 HEAD 用分位数回归（pinball loss）直接预测 τ ∈ {0.1, 0.25, 0.5, 0.75, 0.9} 五个分位数，另设均值 HEAD（L2 回归原始 10 日收益）与胜率 HEAD（BCE）预测 `P(收益 > 0)`。分位数给出绝对收益分布，均值 HEAD 补足「期望收益」这一分位数不直接给出的量（分位数插值求均值需要额外假设，不用），胜率与无条件基线胜率差回答「上涨概率是否更大」。

### 2. 输出前后处理：分位数单调化 + 胜率一致性校验

五个分位数 HEAD 独立输出会交叉（如 p50 > p75），五个 HEAD 与胜率 HEAD 也会自相矛盾（p50 > 0 但胜率 < 0.5）。因此推理侧固定两步后处理：
1. 单调化：按 τ 升序对五个分位数排序后再输出，保证 `p10 ≤ p25 ≤ p50 ≤ p75 ≤ p90`，并在结果中标记本次输出是否发生过重排。
2. 一致性校验：用分位数插值求 `winRateFromQuantiles`；若 `p50` 与 `winRate - 0.5` 符号相反（方向冲突），或 `|winRate - winRateFromQuantiles| > 0.15`（幅值冲突），则把 `winRate` 与 `winRateDelta` 置为 `null`，页面显示「胜率不可用（模型内部不一致）」，不强行输出矛盾数值。

### 3. 模型形态与运行环境：torch 离线训练 + 纯 JSON 参数 + TS 纯函数推理

训练侧在 Python 用 `torch`（已可用，不依赖 sklearn/lightgbm/pandas）训练小规模模型（线性/浅层 MLP，由样本外评估择优）。线性模型下参数可直接导出为权重/偏置；MLP 导出两层隐藏层的权重矩阵与激活函数标识，推理侧按结构标识执行前向计算 —— v1 优先线性模型，若 MLP 在样本外明显更优再扩展结构标识。产物为纯数值 JSON（含特征名与顺序、维度、标准化均值/方差、五分位 + 均值 + 胜率 HEAD 参数、结构标识、支持窗口长度、训练区间与 `trainedUntil`、样本外摘要）。

运行时由 `shared/analysis/forecastModel.ts` 纯函数 `loadForecastModel(artifact)` + `predictForecast(model, rawFeatures)` 完成校验与前向计算，内部用产物的均值/方差做标准化。这样避开 numpy 2 与 scipy/sklearn/lightgbm 的兼容坑，主进程/worker 与渲染进程均可无痛 import，符合项目「纯函数、无 IO、可单测」的既有风格。

**模型产物如何进包（此前缺口，已定）**：`forecastModel.ts` 保持无 IO；模型 JSON 由主进程侧读取后传入纯函数。由于 `tsconfig.node.json` 未开 `resolveJsonModule`、`tsc` 也不会把 `.json` 复制到 `dist-electron`，构建时需要显式复制 —— 新增 `scripts/copy-forecast-model.mjs`（与现有 `scripts/copy-migrations.mjs` 同型），在 `build:electron` 中先执行，把 `shared/analysis/model/*.json` 复制到 `dist-electron/shared/analysis/model/`。推理发生在 `analysisWorker` 内，worker 用 `fs.readFileSync(path.join(__dirname, '../../shared/analysis/model/pattern-return-forecast.v1.json'))` 读取一次并缓存到模块作用域（worker 每次检索新建，天然不跨请求缓存旧版本）。`electron-builder` 的 `files` 已包含 `dist-electron/**/*`，无需额外配置；渲染进程不读模型文件，预测结果随检索结果返回，因此不受 preload sandbox 的 `import type` 限制。

### 4. 特征与标签口径：共享纯函数、只依赖窗口及之前、30 维固定

`shared/analysis/forecastFeatures.ts` 定义唯一的特征抽取函数 `extractForecastFeatures(bars, window)`，输出 **30 维未标准化原值**（顺序固定，artifact 记录特征名与顺序并在加载时校验维度）。归一化 MUST 不在该函数内完成，而是由 `predictForecast` / 训练数据加载用 artifact 的均值/方差执行。

| 组 | 维数 | 内容 |
| --- | --- | --- |
| 形状 | 9 | 窗口收盘价等距重采样到 9 个点后做 Z-normalize（去均值除标准差） |
| 形状 | 4 | 等分 4 段的线性斜率（对 Z-normalize 后序列做最小二乘） |
| 形状 | 1 | 窗口累计收益（`windowReturn`） |
| 形状 | 1 | 窗口内最大回撤（相对窗口首根） |
| 波动量价 | 1 | 日收益标准差（`windowVolatility`） |
| 波动量价 | 1 | 平均振幅 `(high - low) / close` |
| 波动量价 | 1 | 量比（窗口均量 ÷ 前 60 日均量，前置不足按 1） |
| 波动量价 | 1 | 平均收盘位置 `(close - low) / (high - low)`，振幅为 0 时记 0.5 |
| 上下文 | 3 | 趋势 one-hot（`classifyTrend`：up / down / flat） |
| 上下文 | 3 | 波动率 one-hot（`classifyVolatility`：low / mid / high） |
| 上下文 | 3 | 量能 one-hot（`classifyVolume`：shrink / normal / expand） |
| 上下文 | 1 | 距 60 日高点位置 `close_last / max(high, 60) - 1` |
| 上下文 | 1 | 距 60 日低点位置 `close_last / min(low, 60) - 1` |

合计 30 维。说明：
- `SimilarityBar` 只有 `tradeDate/close/high/low/volume`（无 `open`），因此影线类特征改为「收盘位置」，不引入新的 K 线字段。
- 形状特征与窗口长度无关（重采样到固定 9 点 + 固定 4 段），但其余特征分布在 10/20/40 三种长度下不同，见决策 5。
- 前置历史要求：窗口之前至少 20 根（不足则预测不可用）；不足 60 根时量比与 60 日高低点按可用区段计算并在 `warnings` 记录降级。
- 复权口径：分析服务内部固定前复权，`PatternSimilarityRequest` 没有复权参数，因此不存在「请求为 none 时拒绝」的入口；口径约束改为「只接受前复权序列」——导出阶段校验 `qfq_factor` 存在且 > 0，运行时校验窗口内收盘价均为有限正数，否则该标的预测不可用，绝不用不复权价替代。

标签为窗口末根之后第 10 根前复权收盘价相对末根的累计收益，直接复用 `forwardReturns` 口径。离线训练脚本通过 Node 侧 import 同一份 TS 特征函数导出特征矩阵与标签，Python 侧只负责训练，不重复实现特征。

### 5. 窗口长度覆盖：单模型覆盖 10 / 20 / 40，逐长度评估

`windowLength` 是用户可调参数（预设 10 / 20 / 40），而模型输入维度固定。决策：**训练时对每个候选时间点分别以 10、20、40 三种窗口长度各生成一次样本**（同一标签、三种视角），得到一个单模型；样本外评估 MUST 按窗口长度分组报告 pinball loss、覆盖率与胜率提升。产物记录 `supportedWindowLengths`；若某长度在样本外明显不达标，则从该列表移除，运行时该长度按「当前窗口长度未训练」降级，检索不受影响。

### 6. 切分与评估：时间外切分 + 按周时间块 bootstrap + 全量重训发布

按时间先后切分（训练 ≤2022、验证 2023–2024、测试 2025–2026，最终边界以导出脚本打印的逐年覆盖确认），绝不随机打乱。评估输出分位数 pinball loss、各分位数经验覆盖率、预测胜率相对无条件基线胜率的提升，并按「周」聚类做 block bootstrap 估计区间。由于同日全市场高度相关，1,000 万名义样本只对应约 500 个独立周块，所有结论均标注为描述性统计、不输出 p 值。

两步走：样本外评估用于选择模型容量与超参；**发布用模型 MUST 用冻结超参在「训练 + 验证 + 测试」全区间重训**，产物记录 `trainedUntil` 与评估所用的样本外区间，避免线上模型停留在 2022 年。无条件基线沿用 `selectBaselineWindows` 的确定性抽样口径（按 `hash(stockCode)` 等距抽样、每标的上限 `BASELINE_PER_STOCK_CAP`），保证可复现。

### 7. 训练数据导出：流式 + float32 二进制 + 交易日下采样

库 6.05 GB、2,034 万行，理论样本千万级；CSV 会到 10 GB 量级，且 sql.js 需要整库进内存，不可行。定稿方案：
- 读取用 `better-sqlite3`（已在 dependencies，Node 侧可用），只读打开，按标的分批流式查询，不整库载入内存。
- 导出格式为 `float32` 二进制（特征）+ `int8`/`float32`（标签）+ JSON 元数据（特征名、维度、窗口长度、标的、日期），每分片一个文件；Python 侧用 `numpy.fromfile` + `memmap` 读取，不依赖 pandas。
- 下采样：同一标的同一交易日最多 1 个样本（三种窗口长度视为 3 个样本）；同一交易日全市场按 `hash(stockCode)` 确定性抽样至每交易日 ≤200 个标的。必须保留全部交易日（周块），MUST NOT 按随机抽日期导致时间块丢失。
- 导出日志打印：候选池数、历史充足数、交集数、各年样本数、跳过计数（复权因子缺失 / 历史不足），用于核对。

### 8. 前视与口径隔离

当前形态以 `asOfDate` 硬截断（`electron/services/analysisService.ts` 内的 `truncateToAsOf`，第 112 行）；训练样本的特征严格只用窗口及之前，标签只在窗口之后。候选池口径（排除基金与北交所、保留退市标的、不按历史 ST 过滤）与 `pattern-similarity-search` 一致。披露前复权因子依赖未来分红送转带来的轻微前视局限（这是前复权回测的固有属性，且现有规格强制前复权口径）。

### 9. 基线胜率来源：复用本次检索的无条件基线，不用产物常量

`runPatternSimilarity` 在聚合阶段已用 `selectBaselineWindows` 生成 `baseline`（`BASELINE_MIN_SAMPLE = 100`）与 `comparison`。预测区块的 `baselineWinRate` MUST 取自本次检索 `baseline` 中 `horizon = 10` 的值，`winRateDelta = 预测胜率 - baselineWinRate`。不使用产物内训练期基线常量作为页面数值，避免同一页面出现两套基线。若本次检索 `horizons` 不含 10 或 `baseline.available = false`，`winRateDelta = null`，页面只展示预测胜率本身。产物内仍保留训练期基线胜率，仅用于评估报告追溯。

### 10. 与现有页面与主进程的集成

预测结果作为 `PatternSimilarityResult` 的新增可选字段 `forecast` 随既有检索结果一并返回，复用现有 worker 执行与进度/取消机制，不新增 IPC 通道、不改 `preload` 与 `ipcValidation`。预测在聚合阶段之前计算（只需要当前窗口与模型），不影响扫描与命中排序。`PatternSimilarityView.vue` 在「当前形态」之后渲染预测区块，命中列表与统计保持原样。

预测可用性说明写进既有的 `warnings: string[]`，不扩展 `diagnostics` 的必填结构（`shared/types/index.ts` 第 1901 行）；模型版本、训练截止日与样本外摘要放在 `forecast` 字段内返回。

## Risks / Trade-offs

- [按周时间块仅约 500 个独立块，复杂模型易过拟合] → 优先小容量线性/浅层 MLP + 强正则，以样本外 pinball loss 与覆盖率择优，不用深度网络；明确不追求复杂模型。
- [前复权因子的前视偏差高估历史表现] → 结果口径显式披露；以样本外时间切分而非样本内拟合作为发布依据。
- [numpy 2 与 scipy/sklearn/lightgbm 二进制不兼容] → 训练只依赖 torch 与标准库，不新增 pip 依赖；CI/开发机无需修复整个科学计算栈。
- [训练/推理特征实现漂移] → 唯一 TS 特征纯函数供两侧共用，标准化参数只在产物中；单测覆盖「同一窗口两侧输出一致 + 同参数标准化一致」。
- [模型产物随包发布取不到（worker 内 tsc 不复制 JSON）] → 与 `copy-migrations.mjs` 同型的复制脚本 + 构建链加入口，测试覆盖 worker 内模型加载。
- [模型产物随包发布导致体积/版本管理问题] → JSON 参数体积极小（KB~MB 级），带版本号与维度/哈希校验；缺失或版本不符时优雅降级。
- [发布模型停留在训练截止日之前] → 强制全量重训步骤与 `trainedUntil` 校验。
- [预测结论被误读为投资建议或统计显著] → 页面固定口径提示，历史样本口径与模型预测口径分开表述，禁用「显著/p 值/跑赢」措辞。

## Migration Plan

1. 交付离线训练脚本与模型产物 `shared/analysis/model/pattern-return-forecast.v1.json`，附样本外评估报告（含按窗口长度分组结果、按周时间块区间、前视披露）。
2. 应用侧新增 `forecast` 字段与页面区块，对存量检索结果向后兼容：旧结果无 `forecast` 字段时页面仅显示既有相似命中，预测区块显示不可用。
3. 构建链新增模型复制步骤；无数据库迁移；不改动现有表结构。回滚策略：移除模型产物即可让预测区块降级，检索功能不受影响。

## Open Questions

- 训练/验证/测试的具体时间边界（当前建议训练 ≤2022、验证 2023–2024、测试 2025–2026）需在跑通数据导出后按各年标的覆盖确认。
- 模型容量选择（线性分位数回归 vs 浅层 MLP）由样本外 pinball loss 与覆盖率对比决定，不预先锁死。
- 预测区块是否同时展示「同条件分层下的预测」（如按前置趋势）留待 v1 验证后决定；v1 先给全体 10 日预测。
