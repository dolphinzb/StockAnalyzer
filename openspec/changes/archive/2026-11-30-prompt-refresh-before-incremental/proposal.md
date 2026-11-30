## Why

每日增量更新依赖证券池已包含当天新上市证券；若用户未先刷新证券池就直接点击“增量更新”，新增证券没有日线任务，会被漏掉。当前页面把“刷新证券池”和“增量更新”作为两个独立按钮，用户容易忘记先后顺序。

## What Changes

- 点击“增量更新”时先弹出确认提示，提醒用户先进行“刷新证券池”。
- 弹框提供“我已刷新”和“尚未刷新”两个操作按钮：
  - “我已刷新”：关闭弹框并执行现有增量更新逻辑（调用 `market:sync:incremental`）。
  - “尚未刷新”：仅关闭弹框，不触发任何同步命令。
- 不改变后端 IPC、服务层任务调度、状态轮询和按钮禁用规则；“刷新证券池”仍需用户手动点击现有按钮完成。
- 无 BREAKING 变更。

## Capabilities

### New Capabilities

- 无

### Modified Capabilities

- `market-data-management-ui`: “增量更新”点击行为新增前置确认步骤，只有用户确认已刷新证券池后才调用增量更新 IPC。

## Impact

- `src/views/MarketDataView.vue`：增量更新按钮的点击处理、确认弹框 UI 与弹框状态。
- `src/composables/useMarketDataSync.ts`：预计无需改动，直接复用现有 `runIncremental()`。
- `openspec/specs/market-data-management-ui/spec.md`：增量更新控制需求新增确认场景。
- 测试：前端交互测试（如项目已有对应测试基础设施）补充弹框分支断言；后端服务与 IPC 测试无需改动。
