## 1. 步骤类型与常量

- [x] 1.1 在 `shared/types/index.ts` 新增 `SecuritiesRefreshStep` 与 `SecuritiesRefreshStepStatus`，并给 `SecuritiesRefreshProgress` 增加 `steps?: SecuritiesRefreshStep[]`
- [x] 1.2 新增 `SECURITIES_REFRESH_STEPS` 常量，定义 11 个步骤的 id 与中文标签

## 2. 名录步骤上报

- [x] 2.1 在 `marketUniverseService.syncSecuritiesUniverse` 的 `collect` 中增加步骤 id，抓取前发 `running`、成功后发 `done`（含条数与耗时）、失败发 `failed`（含错误）
- [x] 2.2 为合并写入增加 `merge` 步骤，成功带总数，全部来源失败时标记 `failed`

## 3. 行业步骤与主进程推送

- [x] 3.1 在 `refreshIndustriesDirect` 的 `onProgress` 基础上，于 `electron/index.ts` 维护 `industry` 步骤：首次回调写 `total`，处理中更新 `processed`，结束标记 `done`
- [x] 3.2 在 `marketDataSyncService.refreshSecuritiesDirect` 增加可选 `onStep` 参数并透传给 `syncSecuritiesUniverse`
- [x] 3.3 在 `electron/index.ts` 处理器中维护完整步骤数组，每次更新后用 `event.sender.send` 推送 `{ stage, steps }` 快照；done 事件保留最终结果

## 4. 前端步骤清单

- [x] 4.1 在 `src/stores/securitiesRefresh.ts` 的会话中保存 `steps` 快照，收到事件时整体替换
- [x] 4.2 在 `SecuritiesDirectoryView.vue` 的弹出层渲染步骤清单：状态图标、标签、条数/耗时、失败原因、当前步骤高亮与已运行秒数、行业进度条；顶部显示步骤计数与总用时

## 5. 测试

- [x] 5.1 补充步骤状态测试：来源成功/失败、merge 完成、行业 0 目标与进度更新
- [x] 5.2 补充 store 快照测试：整体替换、页面切换保留、确认关闭后不再恢复
- [x] 5.3 运行 `npm test` 与 `npm run typecheck`，修复本次改动引入的失败

## 6. 校验

- [x] 6.1 运行 `openspec validate add-securities-refresh-step-progress --json` 确认 delta 规格合规
- [x] 6.2 汇报完成状态，不执行归档，等待用户明确指令
