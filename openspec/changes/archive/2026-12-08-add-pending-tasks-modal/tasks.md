## 1. 类型与主进程服务

- [x] 1.1 `shared/types/index.ts` 新增 `MarketPendingTaskItem`（taskKey/stockCode/stockName/securityType/lastSuccessDate/firstMissingDate），并给 `MarketDataAPI` 增加 `getPendingTasks()`
- [x] 1.2 `electron/services/marketDataSyncService.ts` 的 `MarketSyncService` 接口与实现新增 `getPendingTasks()`：基于 `getIncrementalSummary()` 的 `realGapTaskKeys / anchorByTaskKey / gapStartByTaskKey` 生成明细
- [x] 1.3 明细实现一次性读取 `listSecurities(db, { activeOnly: true })` 建名称/类型映射，并按“股票在前、基金在后”分组排序，组内按 `lastSuccessDate` 升序、同日期按代码升序

## 2. IPC 通道与 preload 暴露

- [x] 2.1 `electron/ipcValidation.ts` 在 `SCHEMAS` 中新增无入参 `marketSyncPendingTasks: []`
- [x] 2.2 `electron/index.ts` 注册 `market:sync:pending-tasks`，正常返回明细，异常记录日志并返回空数组
- [x] 2.3 `preload/index.ts` 为 `marketDataAPI` 增加 `getPendingTasks`，调用新通道

## 3. 渲染进程页面

- [x] 3.1 `src/composables/useMarketDataSync.ts` 增加明细列表、加载中与错误状态，以及 `loadPendingTasks()`（与轮询解耦）
- [x] 3.2 `src/views/MarketDataView.vue` 将“真实待补任务数”改为可点击入口：大于 0 时可点击，为 0 时只展示数值
- [x] 3.3 新增待补任务明细弹窗：打开时查询并加载，按返回顺序展示代码/名称/类型/最后成功日期/缺失起始日（股票在上、基金在下），含空状态、错误提示与重试/刷新按钮
- [x] 3.4 弹窗内实现每页 100 条的客户端分页与上一页/下一页，补充表格滚动与响应式样式

## 4. 测试

- [x] 4.1 `tests/unit/ipcChannelContracts.test.ts` 将 `market:sync:pending-tasks` 加入无入参通道契约用例
- [x] 4.2 `tests/unit/marketDataSyncPolling.test.ts` 的 API mock 补齐 `getPendingTasks`
- [x] 4.3 `tests/unit/marketSync.test.ts` 增加用例：明细条数等于 `incrementalTaskCount`、字段完整、停牌覆盖任务不出现、无缺口时返回空数组、股票排在基金之前

## 5. 验证

- [x] 5.1 运行 `npm run test` 并确认新增与存量用例通过
- [x] 5.2 运行 `npm run typecheck` 并确认无类型错误
- [x] 5.3 运行 `openspec validate add-pending-tasks-modal --strict`
- [x] 5.4 手工验证：点击数字打开弹窗、翻页、刷新、空状态；确认打开/关闭弹窗不触发任何同步任务
