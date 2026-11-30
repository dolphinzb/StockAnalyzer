## 1. 增量更新确认弹框

- [x] 1.1 在 `src/views/MarketDataView.vue` 引入 `ref` 与 `Modal` 组件，新增 `showIncrementalConfirm` 显隐状态
- [x] 1.2 将“增量更新”按钮点击从直接调用 `runIncremental` 改为打开确认弹框，保留 `canRunIncremental` 禁用条件
- [x] 1.3 在弹框正文提示“请先刷新证券池”，并说明未刷新可能导致当天新上市证券漏数据
- [x] 1.4 在弹框 footer 添加“尚未刷新”和“我已刷新”按钮：前者仅关闭弹框，后者关闭后调用现有 `runIncremental()`
- [x] 1.5 保持右上角关闭图标和遮罩点击为取消行为，不触发增量更新

## 2. 验证

- [x] 2.1 运行 `npm run typecheck`，确认无 TypeScript 错误
- [x] 2.2 运行 `npx eslint src/views/MarketDataView.vue`，确认无 lint 错误
- [x] 2.3 手动验证：点击“增量更新”弹出提示；“尚未刷新”、关闭图标、遮罩点击均不发起 `market:sync:incremental`；“我已刷新”发起增量并显示原有 toast
- [x] 2.4 运行 `openspec validate prompt-refresh-before-incremental --strict`，确认制品校验通过
