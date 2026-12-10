# 计划：股票列表更新步骤清单进度

## 1. 背景与目标
- 关联 proposal：`add-securities-refresh-step-progress/proposal.md`
- 业务问题：现行进度只有粗阶段，无法判断每一步完成、卡住或失败。
- 用户场景：点击更新后看到 11 个固定步骤的状态、条数、耗时与错误。
- 成功标准：步骤清单实时更新；单步失败可见；行业 0 目标明确显示；页面切换后恢复；无状态表/轮询。
- 不在范围内：逐只行业请求日志、取消、单步重试、自动归档。

## 2. 现状与约束
- 现有进度事件只有 `stage` 与行业 `processed/total`；`syncSecuritiesUniverse` 内部按来源顺序抓取，来源日志只有 `log.info`。
- 渲染进程已有模块级进度 store 与不可关闭弹出层。
- 约束：不写 `sync_state` / `security_industry_sync_state`；不改写入语义；不自动归档。

## 3. 总体架构
- 主进程维护步骤快照，随每次进度事件全量推送；渲染进程按快照渲染清单。
- 步骤定义集中在 `shared/types`，主进程与渲染进程共用顺序与标签。
- 关键链路：点击 → 进度事件（steps 快照）→ store → 步骤清单。

## 4. 模块设计
### 4.1 步骤类型与常量
- `SecuritiesRefreshStep`：`id` / `label` / `status` / `count?` / `durationMs?` / `error?` / `startedAt?`。
- `SECURITIES_REFRESH_STEPS`：11 个固定步骤，顺序即展示顺序。

### 4.2 名录步骤上报
- `syncSecuritiesUniverse` 的 `collect` 增加步骤 `id`：调用前 `running`，成功 `done` + 条数 + 耗时，失败 `failed` + 错误。
- 合并写入作为 `merge` 步骤；全部来源失败时标记 `failed`。

### 4.3 行业步骤上报
- `refreshIndustriesDirect` 的 `onProgress` 映射到 `industry` 步骤；首次回调写入 `total`，结束时 `done` + 已处理数；0 目标直接 `done`。

### 4.4 主进程快照与 IPC
- `MarketSyncService.refreshSecuritiesDirect` 增加可选 `onStep`。
- `electron/index.ts` 维护步骤数组，收到更新后替换对应步骤并发送 `{ stage, steps }`。

### 4.5 渲染进程
- store 保存 `steps` 快照并随会话保留。
- 页面渲染步骤清单：状态图标、条数/耗时、高亮当前步骤、失败红色与错误、行业进度条。

## 5. 数据设计
- 无表结构变更；步骤只在内存与 IPC 事件中流转。

## 6. 接口设计
### 6.1 内部接口
- `SecuritiesRefreshProgress.steps?: SecuritiesRefreshStep[]`。
- `refreshSecuritiesDirect(onStep?)` 与 `refreshIndustriesDirect(..., { onProgress })` 的步骤映射。

### 6.2 外部接口
- 仍复用 `market:securities:refresh:progress`，不新增通道。

## 7. 关键流程
1. 点击更新 → 步骤数组初始化为全 `pending`。
2. 每个名录来源 running → done/failed，快照推送。
3. merge 步骤 running → done/failed。
4. industry 步骤 running，按 `processed/total` 更新；0 目标直接 done。
5. done 事件带最终结果；弹层保留清单，用户关闭。

## 8. 非功能设计
- 可靠性：每次推送全量快照，丢失中间事件也能靠下一次快照恢复。
- 可读性：运行中步骤显示已运行秒数；最终失败信息保留。
- 兼容性：旧的三阶段事件字段保留。

## 9. 风险与取舍
- [事件体积] → 11 个步骤快照很小。
- [某来源长耗时] → 行内秒数持续增长，用户可判断是否变慢。
- [单步失败但整体成功] → 失败行红色 + 最终结果明确成功数量。

## 10. 与 OpenSpec 工件的对应关系
- proposal 范围落到 4、6、7 节。
- 三个 delta 规格分别由 4.2/4.3、4.5、4.4/4.5 实现。
- design 的 D1~D5 对应 3、4、7、9 节。
- tasks 各组任务对应上述模块。
