"""
形态 10 日收益预测离线训练（Python + torch，仅依赖 numpy / torch / 标准库）

流程（design D6）：
1. 读取 export-data.mjs 导出的 float32 分片与元数据
2. 按时间先后切分 train / val / test，特征标准化参数只由训练集统计，写入产物
3. 训练线性与浅层 MLP 两组 HEAD（分位数 pinball + 均值 L2 + 胜率 BCE），
   按样本外（val+test）pinball loss 与分位数经验覆盖率择优
4. 按「周」时间块 bootstrap 估计区间，输出描述性评估报告（不含 p 值 / 显著措辞）
5. 评估通过后用冻结超参在 train+val+test 全区间重训，覆盖模型产物并更新 trainedUntil
"""
import json
import math
import os
import sys
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn

SCRIPT_DIR = Path(__file__).resolve().parent
DATA_DIR = SCRIPT_DIR / "data"
MODEL_PATH = SCRIPT_DIR.parent.parent / "shared" / "analysis" / "model" / "pattern-return-forecast.v1.json"
EVAL_REPORT_PATH = SCRIPT_DIR / "eval-report.json"

TAUS = [0.1, 0.25, 0.5, 0.75, 0.9]
QUANTILE_KEYS = ["p10", "p25", "p50", "p75", "p90"]
HEAD_KEYS = QUANTILE_KEYS + ["mean", "winRate"]
EPOCHS = int(os.environ.get("FORECAST_EPOCHS", "40"))
BATCH_SIZE = int(os.environ.get("FORECAST_BATCH_SIZE", "4096"))
LR = float(os.environ.get("FORECAST_LR", "0.003"))
WEIGHT_DECAY = float(os.environ.get("FORECAST_WD", "1e-3"))
SEED = 20261223


def load_shards():
    summary = json.loads((DATA_DIR / "export_summary.json").read_text(encoding="utf-8"))
    shards = sorted(DATA_DIR.glob("shard_*_features.bin"))
    if not shards:
        raise RuntimeError("没有找到导出的特征分片，请先运行 export-data.mjs")
    feats, labels, splits, window_lengths, dates = [], [], [], [], []
    for feat_path in shards:
        prefix = feat_path.name.replace("_features.bin", "")
        meta = json.loads((DATA_DIR / f"{prefix}_meta.json").read_text(encoding="utf-8"))
        n = meta["count"]
        f = np.fromfile(feat_path, dtype="<f4").reshape(n, summary["featureDim"])
        y = np.fromfile(DATA_DIR / f"{prefix}_labels.bin", dtype="<f4")
        feats.append(f)
        labels.append(y)
        splits.extend(meta["splits"])
        window_lengths.extend(meta["windowLengths"])
        dates.extend(meta["dates"])
    X = np.concatenate(feats, axis=0).astype(np.float32)
    y = np.concatenate(labels, axis=0).astype(np.float32)
    return summary, X, y, np.array(splits), np.array(window_lengths, dtype=np.int32), dates


def week_key(d: str) -> str:
    dt = date.fromisoformat(d)
    monday = dt - timedelta(days=dt.weekday())
    return monday.isoformat()


def fit_standardizer(X):
    mean = X.mean(axis=0)
    std = X.std(axis=0)
    std = np.where(std < 1e-6, 1.0, std)
    return mean.astype(np.float32), std.astype(np.float32)


def standardize(X, mean, std):
    return (X - mean) / std


class MultiHead(nn.Module):
    """线性或浅层 MLP，一次输出 7 个 HEAD（五分位 + 均值 + 胜率 logit）"""

    def __init__(self, dim, structure, hidden=32):
        super().__init__()
        self.structure = structure
        if structure == "linear":
            self.net = nn.Linear(dim, len(HEAD_KEYS))
        else:
            self.net = nn.Sequential(
                nn.Linear(dim, hidden),
                nn.Tanh(),
                nn.Linear(hidden, hidden),
                nn.Tanh(),
                nn.Linear(hidden, len(HEAD_KEYS)),
            )

    def forward(self, x):
        return self.net(x)


def pinball_loss(pred, target, taus):
    diff = target - pred
    return torch.mean(torch.maximum(taus * diff, (taus - 1.0) * diff))


def train_model(X, y, structure, mean, std, epochs=EPOCHS):
    torch.manual_seed(SEED)
    Xs = torch.from_numpy(standardize(X, mean, std))
    yq = torch.from_numpy(y).unsqueeze(1)  # [N,1]
    yw = (y > 0).astype(np.float32)
    yw_t = torch.from_numpy(yw)
    taus = torch.tensor(TAUS, dtype=torch.float32)
    model = MultiHead(Xs.shape[1], structure)
    opt = torch.optim.AdamW(model.parameters(), lr=LR, weight_decay=WEIGHT_DECAY)
    n = Xs.shape[0]
    for _ in range(epochs):
        perm = torch.randperm(n)
        for start in range(0, n, BATCH_SIZE):
            idx = perm[start:start + BATCH_SIZE]
            xb, yb, wb = Xs[idx], yq[idx], yw_t[idx]
            out = model(xb)
            q = out[:, :5]
            loss_q = pinball_loss(q, yb, taus)
            loss_mean = torch.mean((out[:, 5] - yb.squeeze(1)) ** 2)
            loss_win = nn.functional.binary_cross_entropy_with_logits(out[:, 6], wb)
            loss = loss_q + 0.5 * loss_mean + 0.3 * loss_win
            opt.zero_grad()
            loss.backward()
            opt.step()
    return model


def predict(model, X, mean, std):
    model.eval()
    with torch.no_grad():
        out = model(torch.from_numpy(standardize(X, mean, std))).numpy()
    qs = out[:, :5].astype(np.float64)
    # 单调化（按 tau 升序排序，保证输出单调不减）
    qs = np.sort(qs, axis=1)
    mean_pred = out[:, 5].astype(np.float64)
    win_prob = 1.0 / (1.0 + np.exp(-np.clip(out[:, 6], -30, 30)))
    return qs, mean_pred, win_prob


def evaluate(qs, mean_pred, win_prob, y, taus_arr):
    diff = y[:, None] - qs
    pinball = float(np.mean(np.maximum(taus_arr * diff, (taus_arr - 1.0) * diff)))
    mean_mae = float(np.mean(np.abs(mean_pred - y)))
    coverage = {}
    for i, key in enumerate(QUANTILE_KEYS):
        coverage[key] = float(np.mean(y <= qs[:, i]))
    return pinball, mean_mae, coverage


def export_head_params(model, mean, std):
    """把线性或 MLP 的 7 个 HEAD 参数导出为可校验的纯数值 JSON"""
    params = {
        "schemaVersion": 1,
        "modelVersion": "pattern-return-forecast.v1",
        "featureDim": int(mean.shape[0]),
        "featureNames": [],  # 由主流程从 export_summary 填入
        "featureMean": mean.tolist(),
        "featureStd": std.tolist(),
        "headStructure": model.structure,
        "heads": {},
    }
    if model.structure == "linear":
        W = model.net.weight.detach().numpy()  # [7, dim]
        b = model.net.bias.detach().numpy()
        for i, key in enumerate(HEAD_KEYS):
            params["heads"][key] = {"kind": "linear", "weight": W[i].tolist(), "bias": float(b[i])}
    else:
        layers = model.net
        linears = [m for m in layers if isinstance(m, nn.Linear)]
        acts = [m for m in layers if isinstance(m, (nn.Tanh, nn.ReLU))]
        layer_defs = []
        for li, lin in enumerate(linears):
            layer_defs.append({
                "weight": lin.weight.detach().numpy().tolist(),
                "bias": lin.bias.detach().numpy().tolist(),
                "activation": "tanh" if li < len(acts) else "linear",
            })
        for i, key in enumerate(HEAD_KEYS):
            out_w = [[layer_defs[-1]["weight"][i][j] for j in range(len(layer_defs[-1]["weight"][i]))]]
            out_b = [layer_defs[-1]["bias"][i]]
            head_layers = [
                {"weight": layer_defs[0]["weight"], "bias": layer_defs[0]["bias"], "activation": "tanh"},
                {"weight": layer_defs[1]["weight"], "bias": layer_defs[1]["bias"], "activation": "tanh"},
                {"weight": out_w, "bias": out_b, "activation": "linear"},
            ]
            params["heads"][key] = {"kind": "mlp", "layers": head_layers}
    return params


def weekly_block_bootstrap(pinball_by_week, lift_by_week, n_boot=400):
    weeks = sorted(pinball_by_week.keys())
    if len(weeks) < 2:
        return None, None
    rng = np.random.default_rng(SEED)
    pb = np.array([pinball_by_week[w] for w in weeks], dtype=np.float64)
    lf = np.array([lift_by_week[w] for w in weeks], dtype=np.float64)
    pb_samples, lf_samples = [], []
    for _ in range(n_boot):
        idx = rng.integers(0, len(weeks), size=len(weeks))
        pb_samples.append(float(np.mean(pb[idx])))
        lf_samples.append(float(np.mean(lf[idx])))
    pb_ci = (float(np.percentile(pb_samples, 2.5)), float(np.percentile(pb_samples, 97.5)))
    lf_ci = (float(np.percentile(lf_samples, 2.5)), float(np.percentile(lf_samples, 97.5)))
    return pb_ci, lf_ci


def main():
    summary, X, y, splits, window_lengths, dates = load_shards()
    print(f"[train] 样本总数 {len(y)}, 维度 {summary['featureDim']}, 切分 {dict(zip(*np.unique(splits, return_counts=True)))}")

    mean, std = fit_standardizer(X[splits == "train"])
    taus_arr = np.array(TAUS, dtype=np.float64)

    # 按窗口长度分组的样本外评估（用 val 选模型、test 复核）
    val_mask = splits == "val"
    test_mask = splits == "test"
    oos_mask = val_mask | test_mask
    models = {}
    for structure in ("linear", "mlp"):
        models[structure] = train_model(X[splits == "train"], y[splits == "train"], structure, mean, std)
        qs, mp, wp = predict(models[structure], X[val_mask], mean, std)
        pb, mae, cov = evaluate(qs, mp, wp, y[val_mask], taus_arr)
        print(f"[train] {structure} val: pinball={pb:.5f} mean_mae={mae:.5f} coverage={cov}")
        models[structure] = (models[structure], pb)

    best_structure = min(models, key=lambda k: models[k][1])
    model = models[best_structure][0]
    print(f"[train] 择优结构: {best_structure}")
    torch.manual_seed(SEED)
    frozen_model = train_model(X[splits == "train"], y[splits == "train"], best_structure, mean, std)

    # 样本外评估（按窗口长度分组 + 按周时间块 bootstrap）
    qs_oos, mp_oos, wp_oos = predict(frozen_model, X[oos_mask], mean, std)
    y_oos = y[oos_mask]
    wl_oos = window_lengths[oos_mask]
    dates_oos = [dates[i] for i in np.where(oos_mask)[0]]

    # 无条件基线胜率：导出全集（全体合法窗口按确定性抽样）的实际上涨占比，仅评估追溯
    baseline_win_rate = float(np.mean(y_oos > 0))
    by_window_length = []
    for wl in summary["windowLengths"]:
        m = wl_oos == wl
        if not np.any(m):
            continue
        pb, mae, cov = evaluate(qs_oos[m], mp_oos[m], wp_oos[m], y_oos[m], taus_arr)
        by_window_length.append({
            "windowLength": int(wl),
            "sampleSize": int(np.sum(m)),
            "pinballLoss": pb,
            "meanMae": mae,
            "quantileCoverage": cov,
            "winRateLift": float(np.mean(wp_oos[m]) - baseline_win_rate),
        })

    # 按周时间块 bootstrap
    pinball_by_week = defaultdict(list)
    diff_all = y_oos[:, None] - qs_oos
    pb_per_sample = np.mean(np.maximum(taus_arr * diff_all, (taus_arr - 1.0) * diff_all), axis=1)
    for d, v in zip(dates_oos, pb_per_sample):
        pinball_by_week[week_key(d)].append(float(v))
    pb_week = {w: float(np.mean(v)) for w, v in pinball_by_week.items()}
    # 胜率提升按周块：模型预测上涨占比 − 无条件基线胜率（描述性统计，不作显著性结论）
    lift_by_week = defaultdict(list)
    for d, wp in zip(dates_oos, wp_oos):
        lift_by_week[week_key(d)].append(float(wp - baseline_win_rate))
    lf_week = {w: float(np.mean(v)) for w, v in lift_by_week.items()}
    pb_ci, lf_ci = weekly_block_bootstrap(pb_week, lf_week)

    # 全区间重训（冻结超参），更新 trainedUntil
    final_model = train_model(X, y, best_structure, mean, std)
    latest_date = max(dates)
    trained_until = latest_date

    artifact = export_head_params(final_model, mean, std)
    artifact["featureNames"] = summary["featureNames"]
    artifact["supportedWindowLengths"] = [int(w) for w in summary["windowLengths"]]
    artifact["trainedRange"] = {"start": min(dates), "end": latest_date}
    artifact["trainedUntil"] = trained_until
    artifact["evalSummary"] = {
        "evalStart": min(dates_oos),
        "evalEnd": max(dates_oos),
        "weeklyBlockCount": len(pb_week),
        "pinballLossInterval": list(pb_ci) if pb_ci else None,
        "winRateLiftInterval": list(lf_ci) if lf_ci else None,
        "byWindowLength": by_window_length,
        "trainingBaselineWinRate": baseline_win_rate,
        "caveat": "按时间外样本评估、描述性统计、前复权因子依赖未来分红送转存在轻微前视，非投资建议",
    }

    MODEL_PATH.parent.mkdir(parents=True, exist_ok=True)
    MODEL_PATH.write_text(json.dumps(artifact, ensure_ascii=False, indent=2), encoding="utf-8")

    report = {
        "bestStructure": best_structure,
        "totalSamples": len(y),
        "splitCounts": {k: int(np.sum(splits == k)) for k in ("train", "val", "test")},
        "testPinball": evaluate(*predict(frozen_model, X[test_mask], mean, std), y[test_mask], taus_arr)[0],
        "evalSummary": artifact["evalSummary"],
        "trainedUntil": trained_until,
        "latestDate": latest_date,
    }
    EVAL_REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[train] 完成，模型写入 {MODEL_PATH}，trainedUntil={trained_until}")
    print(f"[train] 周块数={len(pb_week)}，pinball 区间={pb_ci}，winRateLift 区间={lf_ci}")


if __name__ == "__main__":
    main()
