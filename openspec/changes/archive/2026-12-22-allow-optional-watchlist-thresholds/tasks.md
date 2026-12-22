## 1. 共享阈值规则与数据层

- [x] 1.1 新增 `shared/utils/watchlistThresholds.ts`：提供空值判断、成对合法性与监控开启阈值校验纯函数，覆盖都空、仅一项、非正数、卖出≤买入等结果与错误文案
- [x] 1.2 新增 `sql/migrations/002_optional_watchlist_thresholds.sql`：重建 `watchlist_stocks` 使 `buy_threshold` / `sell_threshold` 可空，完整复制既有列（含 `id`、`sort_order`、时间戳）并重建索引，`monitor_enabled` 默认值设为 0
- [x] 1.3 更新 `electron/database.ts` 类型为 `number | null`，读取映射保留 `null`；`addStock` 校验成对规则；`updateStock` 按合并后的最终阈值与监控状态校验后再写库，非法时抛出 `INVALID_THRESHOLD`
- [x] 1.4 同步可空阈值类型到 `src/types.ts`、`preload/index.ts` 及必需的共享类型声明

## 2. IPC 校验与主进程接口

- [x] 2.1 在 `electron/ipcValidation.ts` 新增保留 `null` 语义的可空校验能力（`undefined` 不修改、`null` 清空、数字走正数校验），不改变既有 `v.optional` 行为
- [x] 2.2 调整 `SCHEMAS.watchlistAdd` 使阈值可缺省/可空；新增 `SCHEMAS.watchlistUpdate` 校验 `id`、可空阈值与可选 `monitorEnabled`
- [x] 2.3 `electron/index.ts` 的 `watchlist:add` 处理器将缺省阈值归一化为 `null`；`watchlist:update` 改用 `handleValidated` 注册并保持 `STOCK_NOT_FOUND` 与错误日志

## 3. 渲染层表单、开关与展示

- [x] 3.1 更新 `src/components/StockEditor.vue`：空白阈值按 `null` 提交；两项都空允许保存；仅填一项或非法组合给出明确错误；编辑模式回显可空值
- [x] 3.2 更新 `src/components/StockItem.vue`：阈值展示空值用 `-`，价格高亮仅在对应阈值非空时比较；监控开关改为受控交互，失败时不出现视觉开启
- [x] 3.3 更新 `src/views/WatchlistView.vue`：开启监控前用共享规则检查阈值，缺失/不合法时 `showToast` 提示且不更新；通过后调用 `updateStock` 并处理失败提示；派发 `enabled` 时保留既有类型
- [x] 3.4 检查 `src/views/SecuritiesDirectoryView.vue` 与 `src/stores/watchlist.ts` 适配可空阈值类型，名录预填弹窗可留空保存且失败仍展示 `saveError`

## 4. 告警安全

- [x] 4.1 更新 `electron/services/alertService.ts`：`monitorEnabled` 为假或任一阈值为空时直接返回，确保不发送 `alert:trigger` 与系统通知

## 5. 测试与验证

- [x] 5.1 补充迁移与持久化测试：存量库升级后数据/主键/顺序/阈值保持、重复启动幂等、新库可写入空阈值、迁移后新增 id 不冲突
- [x] 5.2 补充数据库与 IPC 测试：`watchlist:add` 接受空阈值与成对校验、`watchlist:update` 类型校验与显式 `null` 清空语义、开启监控缺阈值被拒绝且不改库
- [x] 5.3 补充前端/告警安全测试（或纯函数测试）：空阈值展示与不高亮、阈值缺失时告警跳过、共享阈值规则各分支、开启监控提示分支
- [x] 5.4 运行 `npm test` 与 `npm run typecheck`，修复本次改动引入的失败
- [x] 5.5 运行 `openspec validate allow-optional-watchlist-thresholds --json` 确认变更合规（实现完成并通过校验后再由用户明确指令决定是否归档）
