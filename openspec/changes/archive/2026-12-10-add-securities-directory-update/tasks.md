## 1. 类型契约与 IPC 校验

- [x] 1.1 在 `shared/types/index.ts` 新增 `SecuritiesRefreshResult`（`success` / `total` / `active` / `industryUpdated` / `error`），并在 `MarketDataAPI` 中声明 `refreshSecurities()`
- [x] 1.2 在 `electron/ipcValidation.ts` 的 `SCHEMAS` 中新增无入参的 `marketSecuritiesRefresh`

## 2. 后端直连名录抓取

- [x] 2.1 在 `electron/services/marketDataSyncService.ts` 增加 `refreshSecuritiesDirect()`：复用 `db` / `limitedFetch` / `limitedSdk()` / `now`，直接调用 `syncSecuritiesUniverse(db, deps, 'all')`，不创建任务、不改控制状态、不启动调度器
- [x] 2.2 在 `electron/services/marketRepository.ts` 新增两个简单查询：列出 `type = 'STOCK' AND industry IS NULL` 的代码与交易所；仅 UPDATE `securities` 行业列的批量写入函数，不写任何状态表

## 3. 后端直连行业补齐

- [x] 3.1 在 `electron/services/industryService.ts` 新增 `refreshIndustriesDirect(db, deps)`：复用 `fetchWithRetry()` 与 1~2 秒随机间隔，逐个下载缺失行业并批量写回 `securities`，失败只记日志，不读写 `security_industry_sync_state`
- [x] 3.2 在 `electron/index.ts` 注册 `market:securities:refresh` 处理器：串行执行名录直连抓取与行业直连补齐，合并返回结果，异常转 `success: false`；用进程内标志防止重复调用并发执行

## 4. Preload 暴露

- [x] 4.1 在 `preload/index.ts` 的 `marketDataAPI` 中增加 `refreshSecurities: () => ipcRenderer.invoke('market:securities:refresh')`

## 5. 股票列表页交互

- [x] 5.1 在 `src/views/SecuritiesDirectoryView.vue` 删除仅重查本地库的「刷新」按钮，新增「更新股票列表」按钮
- [x] 5.2 点击后禁用按钮并显示更新中，调用一次 `refreshSecurities()`，返回成功后执行一次 `loadPage()`，失败用 `useToast` 展示可读错误，不再轮询任何状态

## 6. 测试

- [x] 6.1 补充直连名录抓取测试：断言写入 `securities` 与 `securities_synced_at`，未新增 `sync_state` 任务、未改控制状态、未启动调度器
- [x] 6.2 补充直连行业补齐测试：断言只请求 `industry IS NULL` 的个股、写回三列、不读写 `security_industry_sync_state`、确认无行业不中断
- [x] 6.3 补充 IPC 契约与校验测试：`market:securities:refresh` 通过无入参校验并进入业务逻辑
- [x] 6.4 补充股票列表页交互测试：点击更新走新通道、不调用 `refreshUniverse` / `market:industry:sync`、更新期间按钮禁用、成功后只刷新一次
- [x] 6.5 运行 `npm test` 与 `npm run typecheck`，修复本次改动引入的失败

## 7. 规格收尾

- [x] 7.1 运行 `openspec validate add-securities-directory-update --json` 确认 delta 规格合规
- [x] 7.2 实现与回归通过后归档 change（`openspec archive add-securities-directory-update --yes`），将主规格同步到 `openspec/specs/`
