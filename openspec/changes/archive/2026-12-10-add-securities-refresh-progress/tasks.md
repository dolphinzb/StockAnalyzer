## 1. 进度事件契约与类型

- [x] 1.1 在 `shared/types/index.ts` 新增 `SecuritiesRefreshProgress` 负载类型（`stage` / `processed` / `total` / `success` / `error` / 最终计数），并在 `MarketDataAPI` 声明 `onRefreshProgress(callback): () => void`
- [x] 1.2 新增进度事件通道常量 `market:securities:refresh:progress`（或使用现有字面量约定），明确为只读推送通道

## 2. 主进程发送进度

- [x] 2.1 在 `industryService.refreshIndustriesDirect` 的 options 中增加可选 `onProgress(processed, total)`：在逐个处理前后上报，不改变返回值与无状态语义
- [x] 2.2 在 `electron/index.ts` 的 `market:securities:refresh` 处理器中通过 `event.sender.send` 发送 `universe`、`industry`、`done` 三阶段事件，done 带最终成功/失败与计数

## 3. Preload 订阅

- [x] 3.1 在 `preload/index.ts` 的 `marketDataAPI` 中实现 `onRefreshProgress`，参照 `analysisAPI.onProgress` 的 `ipcRenderer.on` / `removeListener` 模式

## 4. 渲染进程进度 store

- [x] 4.1 新建 `src/stores/securitiesRefresh.ts`：模块级 ref 保存阶段、计数、开始时间、最终结果、`running` 与 `acknowledged`，提供订阅、启动会话、写入进度、写入终态、确认关闭与重置
- [x] 4.2 在 `useSecuritiesUpdate` 中接入 store：点击时创建会话，进度事件写入 store，Promise 结果作为终态兜底，失败也写入结果态

## 5. 弹出层组件与页面接入

- [x] 5.1 扩展 `src/components/Modal.vue`：新增 `closable`（默认 true）与遮罩不拦截导航的配置；关闭按钮与遮罩点击在不可关闭时失效，默认行为保持不变
- [x] 5.2 在 `src/views/SecuritiesDirectoryView.vue` 接入进度弹出层：运行中显示阶段文案、行业计数、进度条与已用时间；完成后显示结果与「关闭」按钮；页面卸载不清除 store，返回时按状态恢复显示

## 6. 测试

- [x] 6.1 补充进度事件测试：行业 `onProgress` 回调计数准确，store 消费 `universe` / `industry` / `done` 三段事件，事件不写状态表
- [x] 6.2 补充 store 与交互测试：进度更新、Promise 兜底终态、确认关闭后不再恢复、页面切换后状态保留
- [x] 6.3 运行 `npm test` 与 `npm run typecheck`，修复本次改动引入的失败

## 7. 规格收尾

- [x] 7.1 运行 `openspec validate add-securities-refresh-progress --json` 确认 delta 规格合规
- [x] 7.2 实现与回归通过后归档 change，将主规格同步到 `openspec/specs/`
