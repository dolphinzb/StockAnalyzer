## Context

`securities` 表已有 `type` 列（`STOCK` / `FUND`），由 `saveSecurities()` 按 `isFund(code)` 推导写入，名录列表项 `SecuritiesDirectoryItem.type` 也已在页面上展示为「类型」列。

查询链路是：`SecuritiesDirectoryView` → `market:securities:list`（`ipcValidation.marketSecuritiesList` 校验）→ `searchSecurities()` 拼 `WHERE` → 返回 `{ items, total, page, pageSize }`。现有条件只有 `is_active`、`exchange`、`code/name LIKE`。

## Goals / Non-Goals

**Goals:**

- 名录页能按「股票 / 基金」收窄结果，且与关键字、交易所、在市状态自由组合。
- 不传 `type` 时行为与现在完全一致（默认全部）。
- 非法枚举值在 IPC 层被拒绝，不进入 SQL。

**Non-Goals:**

- 不新增「类型」列（已有）、不改 `type` 的推导逻辑、不加数据库迁移。
- 不新增其它筛选项（如 `code_source`、上市年份）。
- 不改分页、防抖、过期响应丢弃等既有交互。
- 不处理历史库中 `type` 可能陈旧的问题（升级后执行一次「刷新证券池」即可由 `saveSecurities()` 按 `isFund()` 重写）。

## Decisions

### D1. 以 `securities.type` 列过滤，不用代码号段

**选择**：`searchSecurities()` 在 `type !== 'ALL'` 时追加 `type = ?`。

**理由**：`type` 是已经落库、与列表展示同源的字段；在 SQL 里用号段表达式会与 `isFund()` 形成第二套规则。名录表规模约 7800 行，`type` 无索引也能接受（现有查询本身已有 `LIKE` 条件）。

**替代方案**：用 `code LIKE '5%' OR code LIKE '1[568]%'` 拼 SQL——拒绝，规则重复且难维护。

### D2. 缺省 `ALL`，且 `ALL` 时不产生任何 SQL 条件

**选择**：`SecuritiesDirectoryQuery.type` 可选，缺省 `'ALL'`；`'ALL'` 时不 push 条件。

**理由**：既有调用方（K 线页选股只传 `keyword`）不受影响；`ALL` 走与原 SQL 完全一致的路径，避免执行计划变化。

### D3. 枚举校验放在 IPC schema，repository 再做兜底

**选择**：`ipcValidation.marketSecuritiesList` 增加 `type: v.optional(v.enumOf('query.type', ['ALL', 'STOCK', 'FUND']), 'ALL')`；`searchSecurities()` 内部用 `query.type ?? 'ALL'` 兜底（直接调用 repository 的测试/脚本不传也能工作）。

**理由**：与 `exchange` / `status` 的现有处理方式一致；非法值在 IPC 层即返回 `INVALID_INPUT`，不会到达数据库。

### D4. 页面「类型」下拉放在交易所之前，并与清空筛选联动

**选择**：工具行顺序为 关键字 → **类型** → 交易所 → 状态；`SecuritiesDirectoryQuery` 带上 `type`；`hasFilters` 计算加入 `type !== 'ALL'`；`clearFilters()` 重置为 `ALL`；切换时 `page = 1`。

**理由**：类型是比交易所更粗的维度，放在前面符合筛选习惯；与现有「筛选变更重置页码」规则保持同一实现路径（`onExchangeChange` 同款处理函数）。

### D5. 测试覆盖查询层与校验层

**选择**：

- `tests/unit/securitiesDirectory.test.ts`：仅股票、仅基金、`type` 与 `exchange`/`status` 组合、`total` 与条件一致、`type` 缺省不过滤。
- `tests/unit/ipcValidation.test.ts`：合法枚举通过、非法值返回 `INVALID_INPUT`、缺省填 `ALL`。

**理由**：类型筛选的语义落在 repository，参数契约落在 IPC 校验，两层都需要回归。

## Risks / Trade-offs

- [历史库中 `type` 可能陈旧] → 迁移到基金支持之前的记录若从未刷新证券池，`type` 可能仍是 `STOCK`；执行一次「刷新证券池」后 `saveSecurities()` 会按 `isFund()` 重写。本变更不额外兜底，避免在 SQL 里重复号段规则。
- [新增筛选项改变交互复杂度] → 仅增加一个下拉，且默认「全部类型」，对现有使用者无感。
- [无索引可能变慢] → 名录总量约 7800 行，且已有 `LIKE` 全表匹配；暂不加索引，若后续变慢再评估。

## Migration Plan

1. 不涉及数据库迁移与数据回填。
2. 升级后 `type` 缺省 `ALL`，旧调用方行为不变。
3. 回滚：移除 `type` 参数与下拉即可，无数据副作用。

## Open Questions

无。
