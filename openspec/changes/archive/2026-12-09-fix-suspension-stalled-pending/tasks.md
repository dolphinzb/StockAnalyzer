## 1. 仓库层定向回退

- [x] 1.1 在 `marketRepository.ts` 新增按停牌覆盖任务键回退 `pending` 的函数，仅更新 `status` 与 `updated_at`
- [x] 1.2 确认该函数不处理 `last_success_date = null` 的全量回填任务，也不修改其它 pending 任务

## 2. 主进程补偿入口

- [x] 2.1 修改 `marketDataSyncService.ts` 的 `refreshSuspensions()`，在 `await suspension.refresh()` 成功且数据状态为 `ok` 后执行补偿
- [x] 2.2 增加 idle / 无调度器守卫，刷新失败或数据非 `ok` 时跳过，并记录回退数量日志

## 3. 测试与验证

- [x] 3.1 在 `marketSync.test.ts` 补充回退成功、失败跳过、运行中跳过、其它 pending 不受影响的测试
- [x] 3.2 运行类型检查与相关单元测试，修复发现的问题

## 4. 规格同步

- [x] 4.1 将 delta spec 同步到 `openspec/specs/market-data-sync/spec.md`
- [x] 4.2 验证变更并归档
