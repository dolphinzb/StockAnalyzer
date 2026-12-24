# 形态 10 日收益预测模型 · 重训练操作说明

本目录是「10 日收益预测」模型的**离线训练管线**。模型产物 `shared/analysis/model/pattern-return-forecast.v1.json` 随应用打包发布；应用运行时只做纯函数推理，不触发训练。当行情库新增了足够多的交易日、需要把模型 `trainedUntil` 向前推进时，按本文档重跑训练。

## 1. 运行环境

| 依赖 | 用途 | 说明 |
| --- | --- | --- |
| Node.js + `better-sqlite3` | 导出样本 | 已在项目 `dependencies` 中，只读打开行情库 |
| Python 3.12 + `numpy` + `torch` | 训练模型 | 实测可用版本：`numpy 2.5.3`、`torch 2.13.0+cpu` |
| 行情库 `~/.stockanalyzer/market_data.db` | 数据来源 | 约 6.5 GB；可用环境变量 `STOCKANALYZER_DB` 指定其它路径 |

注意：`scipy 1.11.4` / `sklearn` / `lightgbm` 与 `numpy 2.x` 二进制不兼容、`pandas` 缺失，训练脚本**不依赖**这些库，只需 `numpy` 与 `torch`，无需修复整个科学计算栈。

## 2. 完整重训练步骤

在仓库根目录 `e:/StockAnalyzer` 依次执行：

```bash
# 步骤 1：确保共享特征模块已编译（export-data.mjs 直接 import 编译后的 JS）
npm run build:electron

# 步骤 2：从行情库导出特征与 10 日标签（约 2 分钟，产出 24 个 float32 分片）
node scripts/train-pattern-return-model/export-data.mjs

# 步骤 3：训练并覆盖模型产物与评估报告（约 15~20 分钟，CPU）
FORECAST_EPOCHS=20 FORECAST_BATCH_SIZE=8192 python -u scripts/train-pattern-return-model/train.py

# 步骤 4：把新模型复制进 dist-electron（build:electron 内含 copy-forecast-model.mjs）
npm run build:electron
```

完成后重启应用即可用新模型推理。若只是想验证模型，可跳过步骤 4 直接做命令行验证（见第 5 节），但**打包发布前务必执行步骤 4**。

### 可调训练超参

`train.py` 支持以下环境变量（步骤 3 中的取值即当前发布模型所用）：

| 变量 | 默认 | 含义 |
| --- | --- | --- |
| `FORECAST_EPOCHS` | 40 | 训练轮数；当前发布用 20 |
| `FORECAST_BATCH_SIZE` | 4096 | 批大小；当前发布用 8192 |
| `FORECAST_LR` | 0.003 | AdamW 学习率 |
| `FORECAST_WD` | 1e-3 | 权重衰减 |

训练流程：线性与浅层 MLP 各训练一轮，按样本外（验证集）pinball loss 与分位数覆盖率择优；再用冻结超参在「训练 + 验证 + 测试」全区间重训，覆盖模型产物并更新 `trainedUntil`。

## 3. 产物与中间文件

| 文件 | 说明 | 是否入库 |
| --- | --- | --- |
| `shared/analysis/model/pattern-return-forecast.v1.json` | 模型产物（约 548 KB，含版本、30 维特征名与顺序、标准化均值/方差、MLP 7 个 HEAD 参数、支持窗口长度、训练区间与 `trainedUntil`、样本外评估摘要） | 是，随应用打包 |
| `dist-electron/shared/analysis/model/pattern-return-forecast.v1.json` | 构建副本，worker 实际读取的路径 | 否（构建生成） |
| `scripts/train-pattern-return-model/eval-report.json` | 离线评估报告（择优结构、切分样本数、test pinball、按窗口长度分组指标、按周时间块区间） | 是 |
| `scripts/train-pattern-return-model/data/` | 中间 float32 特征/标签分片与 `export_summary.json`（约 716 MB） | 否，已在 `.gitignore` 忽略，可随时删除重建 |

## 4. 关于 `trainedUntil` 为什么会滞后

标签是「窗口末根之后第 10 个交易日的累计收益」，因此只有窗口末根之后**至少还有 10 根 K 线**时才能生成样本。数据库最新交易日之后的 10 个交易日里，窗口末根尚走不满 10 日，无法标注，不能进入训练（否则前视泄漏）。

因此 `trainedUntil` = 最新可标注窗口末根日期，天然比数据库最新交易日滞后约 10 个交易日。例如数据库最新到 `2026-12-23` 时，`trainedUntil` 为 `2026-12-08`。规格要求二者相差不超过 30 个自然日；重跑训练即可把 `trainedUntil` 向前推进。

## 5. 验证重训练结果

**命令行端到端验证**（以 600519 为例）：

```bash
node -e "
const { SqliteDatabase } = require('./dist-electron/electron/sqliteEngine.js');
const { runPatternSimilarity } = require('./dist-electron/electron/services/analysisService.js');
const db = new SqliteDatabase('C:/Users/AI/.stockanalyzer/market_data.db', { readonly: true });
const r = runPatternSimilarity({ db, request: { stockCode: '600519', windowLength: 20, scope: 'stock', horizons: [1, 10] } });
console.log(JSON.stringify(r.forecast, null, 2));
db.close();
"
```

检查 `forecast.available === true`、`modelVersion`、`trainedUntil` 已更新、分位数单调不减（`p10 ≤ p25 ≤ p50 ≤ p75 ≤ p90`）、`evalSummary` 的样本外区间与按窗口长度分组结果合理。

**回归与校验**：

```bash
npm test && npm run typecheck && npm run build:electron
npx openspec validate add-pattern-return-forecast --json
```

界面验证：启动 `npm run dev`，进入「形态相似」页选标的检索，确认「10 日收益预测」区块显示新的 `trainedUntil`、分位数与胜率差，且模型不可用时能正常降级。

## 6. 常见问题

- **导出报「缺少编译后的特征模块」**：先执行 `npm run build:electron` 生成 `dist-electron/shared/analysis/forecastFeatures.js`。
- **运行时提示「预测模型不可用：预测模型产物版本不兼容 / 特征名或顺序不匹配」**：模型产物与 `shared/analysis/forecastModel.ts` 的 `FORECAST_SCHEMA_VERSION` / `FORECAST_MODEL_VERSION` / `FORECAST_FEATURE_NAMES` 不一致，确认用的是本管线产出的 `pattern-return-forecast.v1.json` 且已执行步骤 4。
- **改了特征或契约后重训**：需同步更新 `shared/analysis/forecastTypes.ts` / `forecastFeatures.ts`、重新走 OpenSpec 变更流程，再依次执行上述步骤；不要单独改产物里的特征名或维度。
- **训练太慢**：降低 `FORECAST_EPOCHS` 或增大 `FORECAST_BATCH_SIZE` 可加速，但会牺牲收敛质量，需对照 `eval-report.json` 的 pinball loss 与覆盖率判断。
- **想让界面一键重训**：当前不支持（设计上应用运行时不引入 Python/torch）；训练保持在软件外按本文档执行。
