## Why

「股票列表」页目前只能查询本地 `securities` 表并重新执行本地查询（「刷新」按钮），名录变化或行业缺失时需要跳到「行情库」页执行带任务调度的「刷新证券池」。用户只需要：从股票列表页一键抓取远程证券名录、接着直接下载缺失的行业分类，结果都写回 `securities` 表。不需要任务表、行业同步状态表、断点续传或进度轮询这套状态管理。

## What Changes

- 新增无入参 IPC 通道 `market:securities:refresh`：主进程先直接调用 `syncSecuritiesUniverse(db, deps, 'all')` 抓取并写入证券名录，再直接抓取 `securities` 中行业为空的个股并写回行业列，一次调用完成两件事。
- 不创建 `sync_state` 任务、不改同步控制状态、不启动日线调度器、不拉 K 线或交易日历；不读写 `security_industry_sync_state` 表。
- 行业范围沿用已确认的 `missing`：只处理 `type = 'STOCK' AND industry IS NULL` 的标的；处理失败只记日志，下次因行业仍为空自然重试，不记录任何同步状态。
- 「股票列表」页删除现有「刷新」按钮，新增「更新股票列表」按钮；点击后调用该通道，等待返回后刷新一次表格即可。
- 请求期间按钮禁用并显示更新中；失败通过 toast 展示可读错误。

## Capabilities

### New Capabilities
- `securities-universe-direct-refresh`: 不经任务调度、不依赖状态表，直接抓取证券名录与缺失行业并写入 `securities` 的 IPC 通道。

### Modified Capabilities
- `securities-directory-ui`: 操作由「刷新本地查询」改为显式的「更新股票列表」按钮；放开「页面不触发同步」边界，限定为仅该按钮发起一次直连更新，打开页/筛选/翻页仍不发起。
- `security-industry-data`: 新增一条直连补齐要求，明确股票列表更新触发的行业补齐只写 `securities`，不读写 `security_industry_sync_state`。

## Impact

- `electron/index.ts`：新增 IPC 处理器，串行执行名录抓取与行业补齐。
- `electron/ipcValidation.ts`：新增无入参通道 schema。
- `electron/services/marketDataSyncService.ts`：暴露直连名录抓取方法，复用现有 SDK / HTTP 依赖。
- `electron/services/industryService.ts`：新增直连行业补齐方法，复用现有单只抓取与限速逻辑，不写状态表。
- `electron/services/marketRepository.ts`：新增「缺失行业代码列表」与「仅写行业列」两个简单查询。
- `preload/index.ts`、`shared/types/index.ts`：暴露并声明新 API。
- `src/views/SecuritiesDirectoryView.vue`：替换按钮并接入单次更新流程。
- 测试：`marketUniverse`、`industry-service`、`ipcValidation`、`ipcChannelContracts`、`securitiesDirectory` 相关单元测试补充。
