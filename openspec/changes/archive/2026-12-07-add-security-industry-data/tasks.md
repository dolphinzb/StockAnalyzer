## 1. 迁移与存储

- [x] 1.1 新增 `sql/market-migrations/003_add_security_industry.sql`：`securities` 追加 `industry` / `industry_source` / `industry_synced_at` 三列（可空），并 `CREATE TABLE IF NOT EXISTS security_industry_sync_state`
- [x] 1.2 更新 `tests/unit/marketDatabase.test.ts` 中 `user_version` 期望值（2 → 3），确认迁移顺序断言仍通过
- [x] 1.3 在仓储层新增：按代码写入行业三列、按状态筛选待处理代码、统计覆盖率与陈旧数、重置残留 `running`
- [x] 1.4 验证存量库升级：三列为 `NULL`、既有 K 线与证券池查询结果不变（显式列名查询，不用 `SELECT *`）

## 2. 数据源探测与解析

- [x] 2.1 用真实请求实测东财 `push2` 单股字段与 F10 `CompanySurvey/PageAjax` 响应，确认行业字段键名与取值形态，把结论回写 `design.md` Open Question 1
- [x] 2.2 实现 `fetchSecurityIndustry(deps, code, exchange)`：无有效行业返回 `skipped`，请求失败（网络错误、结构异常）抛错供重试；数据源最终为 F10（见 2.7）
- [x] 2.3 实现行业值规范化：去空白、识别"无行业/未知/横线"等占位值并归一为 `null`
- [x] 2.4 补单测：正常返回、空响应、字段缺失、占位值、非法 JSON
- [x] 2.5 判定边界调整：缺少 `jbzl` 结构、缺少 `EM2016`、网络/解析错误一律抛错（记 `failed` 可重试）；只有响应结构正常且行业字段明确为空串/占位值才记 `skipped`
- [x] 2.6 补单测覆盖判定边界：明确空串 → `skipped`；缺 `jbzl` → `failed`；缺 `EM2016` → `failed`
- [x] 2.7 数据源切换为东财 F10 `emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/PageAjax` 的 `jbzl[0].EM2016`（push2 `f127` 在本机被拒）：取三级全路径原文，`industry_source` 记 `eastmoney-f10`

## 3. 同步服务 `electron/services/industryService.ts`

- [x] 3.1 实现 `syncIndustries(request, shouldCancel)`：按 `mode` 筛选待处理标的，匀速限速请求，写库 + 写状态
- [x] 3.2 实现失败处理：指数退避、最多 3 次、超出记 `failed` 不阻塞后续
- [x] 3.3 实现批量提交：每 50 只提交一次事务，避免长事务
- [x] 3.4 实现取消检查点与重启恢复（启动时 `running` → 待处理）
- [x] 3.5 实现 `getIndustrySyncStatus()`：运行态 + 覆盖率 + 陈旧数
- [x] 3.6 补单测：`missing` 模式跳过已成功、`all` 模式重刷、失败不中断、断点续跑、覆盖率计算、取消
- [x] 3.7 新增「仅重试失败」入口：通过 `sync({ mode: 'missing', forceRetryFailed: true })` 只把 `failed` 纳入待处理，`success` 与 `skipped` 均跳过
- [x] 3.8 新增「证券池刷新完成后自动补齐」能力：刷新成功后等待调度器空闲，再以 `missing` 模式触发
- [x] 3.9 新增连续失败熔断：连续 15 只失败立即中止本次同步（成功与跳过重置计数），状态暴露中止原因；脚本与页面同步实现
- [x] 3.10 补单测：连续失败触发中止、成功重置计数、跳过重置计数、中止后可续跑
- [x] 3.11 请求节奏改为单并发 + 每只间隔 1~2 秒随机（替代固定 rps + 多并发），降低被识别为批量抓取的概率
- [x] 3.12 行业同步范围限定个股：`type = 'FUND'` 不请求也不写状态，覆盖率统计同步只算个股

## 4. IPC 与契约

- [x] 4.1 在 `shared/types/index.ts` 新增 `IndustrySyncMode`、`IndustrySyncRequest`、`IndustryCoverage`、`IndustrySyncStatus`、`IndustryAPI`
- [x] 4.2 在 `electron/ipcValidation.ts` 的 `SCHEMAS` 新增 `marketIndustrySync`：模式枚举、`rps` 上限、布尔字段类型校验
- [x] 4.3 在 `electron/index.ts` 用 `handleValidated` 注册 `market:industry:sync`、`market:industry:status`、`market:industry:cancel`
- [x] 4.4 在 `preload/index.ts` 暴露独立的 `industryAPI`（不改动 `marketDataAPI` 契约）
- [x] 4.5 补集成测试：非法参数被拒、同步中重复触发被拒、状态查询返回覆盖率
- [x] 4.6 证券名录查询返回 `industry`：`searchSecurities` / `listSecurities` / `getSecurity` 的 SELECT 增加该列并调整列索引，`mergeSecurityRecord` 保留既有行业

## 5. 行情库管理页

- [x] 5.1 新增 `src/composables/useMarketIndustrySync.ts`：动作调用 + 运行期间轮询状态（2s）+ 空闲 10s + 停止轮询
- [x] 5.2 在 `src/views/MarketDataView.vue` 新增「行业数据」区块：模式选择（补齐/全量）、同步按钮、取消、进度条与覆盖率摘要
- [x] 5.3 行情同步运行期间禁用行业同步入口（页面级互斥，避免两个数据源请求叠加），不改动 `marketSyncActions` 既有语义
- [x] 5.4 沿用既有样式变量与 `@media (max-width: 720px)` 规则，窄屏下操作区纵向排列不溢出
- [x] 5.5 移除「同步行业数据」按钮与模式选择，改为：覆盖率只读展示 + 失败数 > 0 时显示「重试失败」按钮
- [x] 5.6 刷新证券池成功后自动触发行业补齐并展示进度；刷新失败时不触发
- [x] 5.7 股票列表页增加「行业」列（`SecuritiesDirectoryItem.industry`），空值显示破折号

## 6. 验证

- [x] 6.1 个股全量实测：3258 只剩余个股一次性跑完，**成功 3258 / 失败 0 / 跳过 0**，用时 4859 秒（81 分钟），单并发 + 1~2 秒随机间隔。最终覆盖 5920 只个股（100%），缺失的 1894 只全部是场内基金
- [x] 6.2 抽查 10 只标的的行业值与东财显示一致（覆盖沪/深主板、创业板、科创板、北交所）：个股均返回有效行业，ETF 返回空
- [x] 6.3 `skipped` 构成为 0：本轮失败根因是场内基金（`158xxx` / `160xxx`）没有公司概况结构，已在 SQL 层按 `type = 'FUND'` 排除，不再错记为失败，也不再误触发熔断
- [x] 6.4 跑 `npm run typecheck`、`npm run build:electron`、`npm run test`：类型检查与主进程构建通过，全量 88 个测试文件 / 709 个用例全部通过
- [x] 6.5 统一行业值格式为 F10 三级全路径：清空 849 条旧格式后以 `missing` 模式重刷，849 只全部成功（零失败，21 分钟）。校验：`industry_source` 仅剩 `eastmoney-f10`（5920 条），茅台与五粮液同为「食品饮料-饮料-白酒」、招行与平安银行同为「金融-银行-股份制与城商行」，非三级路径的个股数为 0
- [x] 6.6 运维脚本 `scripts/sync-industry-f10.mjs` 落地：F10 通道、1~2 秒随机间隔、单并发、连续 15 只失败熔断、SQL 层排除基金、支持 `--limit` / `--mode` / `--db`，可中断续跑
