## Context

已核实的现状：

- 行情库 `market_data.db` 由 `electron/migrations.ts` 按 `NNN_name.sql` 顺序执行，版本记录在 `PRAGMA user_version`，单事务包裹，已发布迁移不可修改。当前版本为 2（`001_init.sql`、`002_suspension_events.sql`）。
- `securities` 全部列为 `code / exchange / name / type / list_date / delist_date / is_active / code_source / fetched_at / updated_at`，无行业字段。
- `sync_state` 的 `data_kind` 是 `CHECK IN ('active_codes','delisted_codes','calendar','raw_daily','qfq_daily','hfq_daily')`，新增取值必须改已发布的 `001_init.sql`，与迁移不可变原则冲突。
- 限速/退避工具已存在：`marketSyncPolicy.ts` 提供 `DEFAULT_RPS=3`、`MAX_AUTO_RETRIES=3`、`createPacedRateLimiter`、`computeBackoffDelay`、`computeNextRetryAt`。
- 数据源现成：`marketUniverseService.fetchEastmoneyListingDate` 已在调用东财 F10 `PC_HSF10/CompanySurvey/PageAjax`（带 `Referer` 与 UA），解析 `payload.fxxg` / `payload.jbzl`，目前只取 `LISTING_DATE`。
- 前端管理页 `MarketDataView.vue` 通过 `useMarketDataSync()` 绑定动作，禁用状态由 `busy` 与 `resolveMarketSyncActions` 统一控制。
- 代码库中**没有** `SELECT *` 查询（已全量搜索），因此给 `securities` 追加列不会造成按列下标取值错位。

## Goals / Non-Goals

**Goals:**

- 为约 5900 只个股补齐行业分类（东财三级全路径），落库到 `securities`，可被 SQL 直接查询使用；场内基金不参与。
- 全量同步可在 3~4 小时内完成，支持断点续传、失败重试、进度可见、可取消。
- 覆盖率可查（成功/失败/跳过/缺失），陈旧状态可见。
- 不引入新依赖、不改动任何既有 K 线/复权读写路径。

**Non-Goals:**

- 不做多套分类标准并存（申万/证监会行业）。
- 不做行业历史版本（只存当前值）。
- 不做行业指数、行业 K 线、行业成分股统计。
- 不做自动定时同步（本期仅手动触发）。
- 不包含"同行业加权"业务逻辑（属于相似性分析侧）。

## Decisions

### D1 数据源：东财 F10 公司概况 `jbzl.EM2016`（push2 已弃用）

`GET https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/PageAjax?code=sh600519&type=HSF10`

| 字段 | 实测取值 | 含义 |
|---|---|---|
| `jbzl[0].EM2016` | `食品饮料-饮料-白酒` | 东财三级行业全路径（`-` 分隔） |
| `jbzl[0].INDUSTRYCSRC1` | `制造业-酒、饮料和精制茶制造业` | 证监会门类-大类 |

弃用 push2 `f127` 的原因（2026-12-07 复测）：push2 `stock/get` 在本机多个网络下被拒——并发 8 跑约 70 次后持续 `fetch failed`，降到 2 rps 串行仍被拒，而同一时间 emweb F10 通道稳定可用。原设计选 push2 的唯一理由是没有格式冲突，现在既然只能用 F10，就整列切到 F10 单源，`industry_source = 'eastmoney-f10'`。

**单源原则不变**：`白酒Ⅱ`（push2）与 `食品饮料-饮料-白酒`（F10）不能共存于同一列，否则同行业字符串相等判定失效。切换后须以 `mode = 'all'` 全量重刷一次，库里只保留 F10 一种格式。

### D2 分类标准：东财三级全路径，只存一个行业列

- `industry`：保存 `EM2016` 原文（如「食品饮料-饮料-白酒」），不拆分、不推断
- `industry_source`：取值 `'eastmoney-f10'`，与历史 push2 数据区分，便于整列重刷时识别
- 不引入申万/证监会分类：F10 同时返回的 `INDUSTRYCSRC1` 是证监会门类-大类，与 EM2016 口径不同，不混存

**为什么存全路径**：F10 不提供「二级名」这种短名称，拆段需要自定义规则且无法回滚；全路径是接口原文，同行业判定（字符串相等）依然成立，展示层如需短名可自行取其中一段。

### D3 落库：`securities` 追加三列，不建独立表

```sql
ALTER TABLE securities ADD COLUMN industry TEXT;
ALTER TABLE securities ADD COLUMN industry_source TEXT;
ALTER TABLE securities ADD COLUMN industry_synced_at INTEGER;
```

- **为什么加列**：一对一关系、单一标准、查询时无需 JOIN；`industry_source` 已为将来切换标准留出区分能力。
- **为什么不建独立表**：独立表的价值在于"多标准并存 + 历史版本"，本期两者都不做，建表属于过度设计。
- 三列全部可空：旧库升级后为 `NULL`，任何既有查询不受影响；已确认代码无 `SELECT *`。

### D4 同步状态：独立表 `security_industry_sync_state`，不扩展 `sync_state`

```sql
CREATE TABLE IF NOT EXISTS security_industry_sync_state (
  code TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('pending','running','success','failed','skipped')),
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);
```

- **为什么不复用 `sync_state`**：其 `data_kind` 是 `CHECK` 枚举，新增 `'industry'` 必须修改已发布的 `001_init.sql`，违反迁移不可变；且 `sync_state` 的任务粒度与重试语义绑定的是"行情日期区间任务"，与"单只证券的元数据"语义不同。
- `status = 'skipped'` 用于"接口查不到该标的行业"（典型是退市股），与 `'failed'`（临时失败可重试）区分，避免无意义重试。

### D5 同步流程：单并发 + 随机间隔 + 退避重试 + 断点

- 遍历个股（`type = 'STOCK'`，含 `is_active = 0` 的退市股，见 D6）。
- 每个标的：查状态表 → `success` 跳过（除非强制刷新）→ 请求 → 解析 → 写 `securities` 三列 + 状态表 `success`。
- 请求走 `createJitteredRateLimiter`：**并发固定 1，相邻请求间隔 1~2 秒随机**。固定节奏本身就是最明显的机器特征，随机化后接近真人逐页浏览。代价是全量变慢：约 5900 只个股 × 平均 1.5 秒 ≈ 2.5 小时，因此不再把「30 分钟量级」作为验收线。
- 失败：`computeBackoffDelay` 指数退避，最多 `MAX_AUTO_RETRIES = 3` 次；仍失败置 `failed` 并记录 `last_error`，不阻塞后续标的。
- 批量提交：每 50 只提交一次事务，避免长事务与 WAL 膨胀。
- 可取消：外部 `shouldCancel()` 检查点，取消后保留已完成部分，状态仍可续跑。
- 进程重启：启动时把残留 `running` 重置为 `pending`（与 `resetInterruptedTasks` 同思路）。

### D6 覆盖范围：在市 + 退市个股，场内基金排除

- 必须包含 `is_active = 0`：相似性分析保留退市样本以缓解幸存者偏差，若退市股无行业，其"同行业加权"永远失效。实测退市股 339 只 100% 拿到行业，无需备用来源。
- **北交所标的可正常获取**：已实测 920xxx 返回有效三级路径，此前「北交所查不到」的结论来自 push2 通道。
- 场内基金（ETF/LOF/REITs）没有公司概况，F10 不返回 `jbzl`，请求必然失败。因此在 SQL 层直接排除 `type = 'FUND'`：不请求、不写状态、不计入覆盖率。此前把基金纳入，导致 524 只被判 `failed`，每次「重试失败」都白跑一遍，并加剧了风控。

### D7 陈旧判定与刷新模式

- `industry_synced_at` 超过 180 天视为陈旧，UI 提示可重新同步。
- 两种触发模式：`missing`（只补 `industry IS NULL` 或状态非 success 的标的）、`all`（全量重刷，覆盖已有值）。
- 默认 `missing`：首次同步后日常只需补新增标的，成本从数小时降到秒级。

### D8 契约与 IPC

```ts
type IndustrySyncMode = 'missing' | 'all';

interface IndustrySyncRequest {
  mode?: IndustrySyncMode;   // 默认 'missing'
  rps?: number;              // 可选，默认 DEFAULT_RPS
  forceRetryFailed?: boolean;// 默认 false
}

interface IndustryCoverage {
  total: number;
  success: number;
  failed: number;
  skipped: number;
  missing: number;
  lastSyncedAt: number | null;
  staleCount: number;        // industry_synced_at 超过 180 天
}

interface IndustrySyncStatus {
  running: boolean;
  mode: IndustrySyncMode | null;
  processed: number;
  total: number;
  startedAt: number | null;
  coverage: IndustryCoverage;
}
```

IPC：

- `market:industry:sync` — `(request: IndustrySyncRequest) → { started: boolean; reason?: string }`
- `market:industry:status` — `() → IndustrySyncStatus`
- `market:industry:cancel` — `() → void`

进度沿用项目既有方式：**状态快照 + 前端轮询**（与 `useMarketDataSync` 一致），不新增事件通道。

### D9 与相似性分析的衔接

本变更只写数据，不做任何"加权"逻辑。相似性分析侧读取方式为 `securities.industry`，`NULL` 视为"无行业"，不参与同行业排序/分层。

**已知局限必须记录**：只存当前行业，无历史快照。用当前行业给历史 K 线样本加权，本质是前视偏差（公司可能已转型或被重组）。该局限不可通过本变更消除，必须在相似性分析的口径说明中交代。

## Risks / Trade-offs

- **[接口字段未验证]** `jbzl[0].EM2016` 的键名与取值可能与本设计假设不同 → 已用真实请求实测并存档；解析失败一律记 `failed`（可重试），绝不写入猜测值。
- **[第三方接口变更或封禁]** 逐只约 5900 次请求 → **单并发 + 1~2 秒随机间隔** + `Referer`/UA + 指数退避；失败不阻塞；必要时可临时停跑。
  - **实测（2026-12-06 / 12-07）**：push2 通道并发 8 + 10 rps 跑约 70 次后被持续拒绝（降到 2 rps 串行、等待 1 分钟后仍失败）；同一时间 emweb F10 通道稳定。因此数据源切到 F10，节奏收敛为单并发随机间隔，首次全量约 2.5 小时。
  - **无批量替代**：F10 是逐只页面接口，无批量形态；行业板块接口（`clist/get?fs=b:BKxxxx`）可批量取成分股，但板块层级无法可靠区分，且板块名与 F10 命名不一一对应，混用会破坏"同行业字符串相等"的判定，故不采用。
- **[加列影响既有查询]** 若存在 `SELECT *` 或按位置取值会错位 → 已全量确认无 `SELECT *`；实现时新增查询必须显式列出列名。
- **[退市股查不到行业]** → `skipped` + 覆盖率披露，不重试、不阻塞。
- **[行业滞后]** 公司转型后行业分类更新不及时 → `industry_synced_at` + 180 天陈旧提示；不宣称实时准确。
- **[语义误用]** 后续可能被用来做"历史时点行业"判断 → 在类型注释与 spec 中写明"仅当前值，无历史版本"。

## Migration Plan

1. 新增 `003_add_security_industry.sql`：三条 `ALTER TABLE ... ADD COLUMN` + 一张 `CREATE TABLE IF NOT EXISTS security_industry_sync_state`。
2. 迁移前自动备份由既有机制负责（`database-schema-migration` 的"迁移前生成可恢复备份"）。
3. `PRAGMA user_version` 从 2 升至 3；更新 `tests/unit/marketDatabase.test.ts` 中两处版本断言。
4. 回滚：列保留不影响旧代码（旧版本不查这些列）；`security_industry_sync_state` 孤立存在也无害。因此无需回滚脚本，只需停用入口。
5. 上线顺序：迁移 → 同步服务 → IPC → UI。任一步失败，行业列保持 `NULL`，相似性分析的"同行业加权"按无行业处理。

## Open Questions

1. ~~行业字段选哪个~~ → **已定**：F10 `jbzl[0].EM2016` 三级全路径；push2 `f127` 因接口被拒而弃用（见 D1）。
2. ~~是否需要一级行业~~ → `EM2016` 本身含一级、二级、三级，全路径入库后可由展示层或分析层按 `-` 切分取任一级。存量 push2 数据须整列重刷后才能享受这一能力。
3. ~~接口的空值与异常值形态~~ → **已实测**：个股（含北交所、退市股）均返回有效三级路径；场内基金不返回 `jbzl`，已从同步范围排除，不再产生 `skipped`/`failed`。
4. **存量混存风险**：库中若仍有 `industry_source = 'eastmoney'` 的 push2 数据（`白酒Ⅱ` 这类），需执行 `mode = 'all'` 重刷覆盖；重刷完成前，同行业判定会漏配。
5. **陈旧阈值**：180 天是否合适；是否需要"公司更名/重组事件驱动刷新"，本期不做。
6. **是否纳入自动同步调度**：现有 `sync_state` 调度器只跑行情任务；行业同步是否接入同一调度循环，本期先手动，后续再议。
