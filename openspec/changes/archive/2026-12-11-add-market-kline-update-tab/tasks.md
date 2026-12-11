## 1. 共享类型与校验

- [x] 1.1 `shared/types/index.ts` 新增更新请求（含 `scope`）、结果、步骤、进度类型，`MARKET_KLINE_UPDATE_STEPS` 常量与 `MARKET_KLINE_UPDATE_PROGRESS` 通道
- [x] 1.2 `MarketDataAPI` 增加 `updateKline` 与 `onKlineUpdateProgress`
- [x] 1.3 `electron/ipcValidation.ts` 增加 `marketKlineUpdate` schema（scope 枚举、单只必填代码、日期格式、日期先后由主进程校验）

## 2. 主进程直接更新

- [x] 2.1 `ResumeResult` 增加 `requests`，`collectBarsWithResume` 支持回传拉取进度
- [x] 2.2 `MarketSyncService` 增加 `updateKlineRange(request, onProgress?)`，单只与全市场共用单股流程
- [x] 2.3 单股流程：校验证券与日期 → 收敛截止日 → 取该证券库内早于起始日的最后一根日线作锚点（无则回退日历前一交易日，仅作请求下界）→ 缺口续拉 → 只写入 `[startDate, endDate]` → 全历史重建因子 → 重建周/月线 → 质量检查与缺口记录（仅用户区间）
- [x] 2.4 全市场流程：读取在市证券 → 生成搜狐批量计划（50 只/批）→ 批量结果写入预取缓存 → 逐只本地写入与计算；单只失败记入失败列表并继续
- [x] 2.5 `fetchBars` 增加显式预取缓存开关，更新流程启用、增量语义不变；批量未覆盖的证券回退探针续拉
- [x] 2.6 更新不写任务、不改控制状态、不启动调度器；所有请求复用服务内限速器
- [x] 2.7 `parseSohuHistoryBatch` 改为跳过异常条目、保留同批其它证券数据；被跳过证券按本批无数据处理（空缓存 → 日期探针 → 单股请求），预取层记录缺失代码数量
- [x] 2.8 仓储新增 `readAdjustFactorOnOrBefore`、`hasRawBarAfter`、`readAdjustFactorsInRange`
- [x] 2.9 因子维护改为「尾部 + 无事件」增量：区间之后有数据、区间内有事件、锚点因子缺失、旧因子不一致时全量重算，否则只写新区间并沿用锚点因子
- [x] 2.10 日期探针按缺口区间请求：`beg/end` 跟随 `fetchDates(target, start, end)`，不再固定取全历史

## 3. IPC 与 preload

- [x] 3.1 `electron/index.ts` 注册 `market:kline:update`，维护 6 步快照与总体进度并推送 `market:kline:update:progress`
- [x] 3.2 调度器运行中或已有更新进行中时拒绝请求
- [x] 3.3 `preload/index.ts` 暴露 `updateKline` 与订阅函数

## 4. 前端双 tab

- [x] 4.1 `MarketKlineView.vue` 拆为「K线查看 / 行情更新」两个 tab，保留图表状态
- [x] 4.2 新增 `MarketKlineUpdatePanel.vue`：范围切换（全市场/单只）、证券搜索、起止日期、开始更新；单只只显示更新中与结果摘要，全市场显示总体进度、当前阶段与失败样例，均不展开 6 步清单
- [x] 4.3 单只更新成功后同证券自动刷新图表 tab

## 5. 测试与校验

- [x] 5.1 IPC 契约测试覆盖新通道的非法/合法入参（scope、单只缺代码、日期格式）
- [x] 5.2 直接更新测试：非交易日起点续拉、区间写入、因子与周/月线重建、不产生任务
- [x] 5.3 全市场测试：只遍历在市证券、单只失败不中断、总体计数正确
- [x] 5.4 批量解析测试：异常条目被跳过、同批其它证券数据保留；更新原有「整批抛错」用例
- [x] 5.5 因子策略测试：无事件尾部增量、区间内事件、锚点因子缺失、旧因子不一致、区间之后已有数据
- [x] 5.6 运行 `npm test`、`npm run typecheck`
- [x] 5.7 运行 `openspec validate add-market-kline-update-tab --json`，汇报状态，不执行归档
