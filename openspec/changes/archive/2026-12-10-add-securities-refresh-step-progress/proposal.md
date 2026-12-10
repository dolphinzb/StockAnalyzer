## Why

当前进度弹出层只有「抓取名录 / 下载行业」两个粗阶段：名录阶段是不确定态，用户只能看到终端日志滚动，无法判断每一步是否完成、总共有多少步、卡在哪一步、哪一步报错。

## What Changes

- 进度事件增加结构化 `steps` 快照：每步包含 `id`、`label`、`status`（`pending` / `running` / `done` / `failed`）、`count`、`durationMs`、`error`、`startedAt`。
- 主进程把名录阶段拆成固定步骤：上交所名录、深交所名录、北交所名录、上交所基金、深交所基金、SDK 代码列表、上交所退市清单、深交所退市清单、北交所退市兜底、写入名录；行业补齐作为最后一步。
- 单步失败只标记该步失败并保留错误，其它步骤可继续；全部来源失败时写入步骤标记失败。
- 弹出层改为步骤清单：显示状态、条数、耗时、当前步骤已运行时间与失败原因，顶部显示「步骤 7/11 · 行业 120/3000 · 已用 2 分 15 秒」。
- 不新增数据库表、不写任务状态、不改变名录与行业的写入语义。

## Capabilities

### New Capabilities
无。

### Modified Capabilities
- `securities-universe-direct-refresh`: 直连更新进度由粗阶段扩展为结构化步骤快照，单步失败可观测。
- `securities-refresh-progress`: 渲染进程保留步骤快照，并支持运行中、完成、失败三态展示。
- `securities-directory-ui`: 弹出层由单一进度条改为步骤清单，展示每步状态、条数、耗时与错误。

## Impact

- `shared/types/index.ts`：步骤类型、步骤常量与 `SecuritiesRefreshProgress.steps`。
- `electron/services/marketUniverseService.ts`：各来源抓取前后上报步骤状态。
- `electron/services/marketDataSyncService.ts`、`electron/index.ts`：维护步骤快照并推送进度事件。
- `src/stores/securitiesRefresh.ts`、`src/views/SecuritiesDirectoryView.vue`：步骤清单渲染与失败原因展示。
- 测试：步骤状态流转、单步失败、行业 0 目标、store 快照更新。
