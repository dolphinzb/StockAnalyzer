## 1. 外部数据源与契约探测（先做）

- [x] 1.1 用带 `Referer: https://www.sse.com.cn/` 的请求探测 `https://query.sse.com.cn/commonSoaQuery.do` 的 `sqlId=FUND_LIST`：遍历 `fundType/subClass` 候选组合，确认结果包含 `588000`、51 开头 ETF、50/52/56/58 号段以及 LOF/REITs，记录最终参数组合与代码/名称/上市日期字段名
  - 实测：`fundType=00` 下 `subClass=01/02/03/05/06/08/09` 有数据（04/07 为空），去重 796 条；`588000` 位于 `subClass=09`。字段为 `fundCode / fundAbbr / listingDate`（如 `20201116`）。接口忽略 `pageHelp.pageSize`，单分类一次返回全部行且 `pageCount=1`，翻页只作防御。
- [x] 1.2 用 `https://www.szse.cn/api/report/ShowReport/data?SHOWTYPE=JSON&CATALOGID=1956&TABKEY=tab1&PAGENO=1` 复核 `sys_key / jjywjc / ssrq` 与 `metadata.pagecount`，确认包含 15/16/18 号段
  - 实测：`metadata` 给出 `pagecount=110`、`recordcount=1097`；行字段 `sys_key / jjywjc / ssrq / dqgm`，但 `sys_key` 与 `jjywjc` 被 `<a><u>` 标签包裹，解析前需 `stripHtml`；号段覆盖 15/16/18（含 158000、159915、180606 等）。
- [x] 1.3 用搜狐 `hisHq` 请求 `cn_588000` 与 `cn_510050`，确认 `status=0` 且 `hq` 非空；抽取一只已知分红的场内基金核对 `deriveSohuFactors()` 输出，记录口径异常
  - 实测：`cn_588000 / cn_510050 / cn_159915 / cn_510880` 均 `status=0` 且 `hq` 非空；`510880`（红利ETF）在 2024-01-23 出现 `收盘 - 涨跌额` 相对前收下移 4.5%（分红），现有因子口径可识别该事件，未发现需要特殊处理的异常。
- [x] 1.4 在 `tests/unit/marketUniverse.test.ts` 先写失败用例：`inferSecurityExchange('588000') === 'SH'`、`('159915') === 'SZ'`、`isAShareCode('588000') === false` 保持、`inferSecurityExchange('900901') === null`、`parseSseFundRows` / `parseSzseFundRows` 字段映射与来源值
  - 用例已补并通过（含 SDK 基金入池、基金来源抓取、类型写入）。

## 2. 证券级别识别与基金名录解析

- [x] 2.1 在 `electron/services/marketUniverseService.ts` 导入 `isFund`，新增 `inferSecurityExchange(code)` 与 `isSupportedSecurityCode(code)`；`inferExchange()` / `isAShareCode()` 保持不动
- [x] 2.2 新增 `parseSseFundRows(rows)`：读取 `fundCode / fundAbbr / LIST_DATE`，要求 `isFund(code)` 且交易所由 `inferSecurityExchange()` 得到，`codeSource` 复用 `sse_name`；股票用的 `parseSseRows()` 不改
  - 上市日期实际字段为 `listingDate`（兼容 `LIST_DATE`）。
- [x] 2.3 新增 `parseSzseFundRows(rows)`：读取 `sys_key / jjywjc / ssrq`，`codeSource` 复用 `szse_name`；股票用的 `parseSzseRows()` 不改
  - `sys_key` 含 HTML，先 `stripHtml` 再校验号段。
- [x] 2.4 把 `parseSdkCodes()` 的交易所判断改为 `inferSecurityExchange()`，使 SDK 列表中的基金也能以 `sdk_active` 入池；B 股与非法代码继续被排除
- [x] 2.5 运行 `npm test -- marketUniverse`，确认 1.4 的失败用例转绿且原有 A 股/B 股断言不回归
- [x] 2.6 放宽 `shared/utils/securities.ts` 的 `isFund()` 沪市号段（`5[01268]` → `5\d`，深市不变），同步 `etf-trade-fee` 规格号段枚举；补单测覆盖 `530000 / 551000` 的识别、价格精度、费用与自选下载校验口径

## 3. 交易所基金名录来源接入证券池

- [x] 3.1 在 `marketUniverseService.ts` 增加上交所基金 `FUND_LIST` 常量（接口 URL、`Referer`、1.1 实测确认的 `fundType/subClass` 组合）与分页常量
- [x] 3.2 新增 `fetchSseFundSecurities(deps)`：按 `pageHelp` 分页请求并调用 `parseSseFundRows()`；单分类空结果不阻断其它分类
- [x] 3.3 新增 `fetchSzseFundSecurities(deps)`：按 `metadata.pagecount` 分页请求并调用 `parseSzseFundRows()`，沿用 `SZSE_HEADERS`
- [x] 3.4 在 `syncSecuritiesUniverse()` 的 `active` 分支追加 `collect('上交所基金名录', ..., 'sse_name')` 与 `collect('深交所基金名录', ..., 'szse_name')`；失败仍只记录告警，全部来源失败时沿用原失败语义
- [x] 3.5 补单测：两个基金来源的 URL 参数、分页终止条件、空结果与异常不阻断其它来源；确认 `delisted` 分支不拉基金名录

## 4. 类型写入与仓储字段

- [x] 4.1 在 `electron/services/marketRepository.ts` 的 `MarketSecurityRow` 增加 `type: 'STOCK' | 'FUND'`；`MarketSecurityInput` 不新增类型字段，`MarketCodeSource` 保持不变
- [x] 4.2 修改 `saveSecurities()`：按 `isFund(row.code)` 写入 `type`，不再写死 `'STOCK'`；`listSecurities()` 与 `getSecurity()` 的 SELECT 增加 `type`
- [x] 4.3 修改 `searchSecurities()` 的 SELECT 与 `shared/types/index.ts` 的 `SecuritiesDirectoryItem`，增加 `type` 字段；`src/views/SecuritiesDirectoryView.vue` 展示类型列，`src/views/MarketDataView.vue` 文案改为「A 股 + 场内基金」
- [x] 4.4 确认不新增数据库迁移：基金来源复用 `sse_name / szse_name`，`securities` 表结构与 `code_source` CHECK 不变；`type` 列沿用 V1 已有定义
  - 未新增 `sql/market-migrations` 文件；`tests/unit/marketDatabase.test.ts` 仍断言 `PRAGMA user_version = 2`，可防止误加迁移。
- [x] 4.5 补单测：`saveSecurities()` 对 588000 写 `FUND`、对 600519 写 `STOCK`；重复同步不把 `FUND` 改写为 `STOCK`；证券目录查询返回基金类型；迁移目录中不出现本变更新增文件

## 5. 任务生成与回归验证

- [x] 5.1 确认 `ensureDailyTasksForAllSecurities()` 未按 `type` 过滤基金；补一条集成用例：证券池含 588000 后，「刷新证券池」为其生成 `588000:raw_daily` 任务且已有股票任务状态不变
- [x] 5.2 补一条增量用例：`588000:raw_daily` 落后于最新交易日时进入增量任务集合，按 `last_success_date` 下一交易日补到最新交易日；停牌分类与批量预取对基金沿用股票口径
- [x] 5.3 运行 `npm test` 与 `npm run typecheck`，确认新增和既有用例全部通过
  - 结果：`npm test` 84 个文件 / 679 用例全绿（含新增 `tests/unit/fundCodeRecognition.test.ts`）；`npm run typecheck` 与 electron 侧 `tsc -p tsconfig.node.json` 均无错误。
- [x] 5.4 手工回归：升级后打开应用确认无需迁移且 `securities` 表结构未变；点击「刷新证券池」确认 `588000` 入池且 `type=FUND`、`code_source` 为 `sse_name` 或 `sdk_active`；点击「全量回填」或「增量更新」确认基金产出日线，股票任务与行情数据不变
  - 已手工确认通过。
- [x] 5.5 运行 `openspec validate add-exchange-traded-funds --strict`，确认变更规格无校验错误
