## 1. 类型与仓储

- [x] 1.1 在 `shared/types/index.ts` 增加 `MarketKlineUpdateUniverse = 'active' | 'delisted'`，并给 `MarketKlineUpdateRequest` 增加可选字段 `universe?`。
- [x] 1.2 在 `electron/services/marketRepository.ts` 的 `listSecurities` options 增加 `delistedOnly?: boolean`，实现 `WHERE is_active = 0`，并保证与 `activeOnly` 互斥。
- [x] 1.3 补充 `listSecurities` 在市/退市/全部三种筛选的单元测试。

## 2. 服务与 IPC

- [x] 2.1 在 `electron/ipcValidation.ts` 的 `marketKlineUpdateValidator` 中校验 `universe` 枚举，缺省补 `'active'`。
- [x] 2.2 在 `electron/services/marketDataSyncService.ts` 的 `updateKlineRange` 中按 `universe` 选择目标：`active` → `activeOnly: true`，`delisted` → `delistedOnly: true`。
- [x] 2.3 更新市场范围为空时的错误文案，区分「没有可更新的在市证券」与「没有可更新的退市证券」。
- [x] 2.4 为服务层补充测试：默认在市、显式退市、退市无数据按 0 条成功、不写 `sync_state`。

## 3. 页面

- [x] 3.1 在 `src/components/MarketKlineUpdatePanel.vue` 增加 `universe` 状态与「在市 / 退市」单选，仅在 `scope = 'market'` 时显示。
- [x] 3.2 单只范围候选搜索改为包含退市证券（`status: 'all'`），并在结果中展示证券状态。
- [x] 3.3 监听 `selectedCode` / `selectedName` prop，在图表页选中证券变化时同步面板代码、名称与关键字。
- [x] 3.4 全市场进度与结果文案按 `universe` 显示「在市证券 / 退市证券」，退市无数据展示写入 0 条而非失败。

## 4. 测试与验证

- [x] 4.1 补充 IPC 校验测试：`universe` 缺省、合法枚举、非法枚举。
- [x] 4.2 补充更新面板纯逻辑测试：请求参数、退市搜索、prop 带入判定（仓库当前无 Vue 组件挂载测试环境）。
- [x] 4.3 运行相关单测与类型检查，确认无回归。
- [x] 4.4 运行 `openspec validate "extend-market-kline-update-to-delisted"` 并确认通过。
