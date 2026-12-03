## Why

证券名录页已经展示「类型」列（股票 / 基金），但筛选只能按关键字、交易所与在市状态。基金入池后本地名录同时包含约 5900 只股票与 1900 只基金，想看「只有基金」或「只有股票」时只能靠关键字猜名字，无法按类型收窄。

## What Changes

- 名录查询入参增加 `type`，取值 `ALL` / `STOCK` / `FUND`，缺省 `ALL` 表示不限制，行为与现状一致。
- `market:securities:list` 的入参校验增加 `type` 枚举校验，非法值按现有 `INVALID_INPUT` 结构拒绝，不执行查询。
- `searchSecurities()` 在 `type !== 'ALL'` 时追加 `type = ?` 条件，与关键字 / 交易所 / 在市状态按 AND 组合，`total` 随条件变化。
- 证券名录页工具行增加「类型」下拉（全部类型 / 股票 / 基金）；切换类型视为筛选变更，页码重置为 1，「清空筛选」一并重置类型。
- 补充查询层与 IPC 校验测试：仅股票、仅基金、类型与交易所/状态组合、`total` 一致性、非法枚举被拒。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `securities-directory-query`: 新增「证券类型筛选」需求，定义 `type` 参数取值、缺省语义与组合规则。
- `securities-directory-ui`: 「页面提供搜索、筛选与分页交互」增加类型筛选控件与页码重置规则。

## Impact

- 代码：`shared/types/index.ts`、`electron/ipcValidation.ts`、`electron/services/marketRepository.ts`、`src/views/SecuritiesDirectoryView.vue`。
- 测试：`tests/unit/securitiesDirectory.test.ts`、`tests/unit/ipcValidation.test.ts`。
- 数据：不执行数据库迁移，`securities.type` 已存在并由 `isFund()` 推导写入；仅新增筛选条件。
- 兼容性：`type` 缺省为 `ALL`，既有调用方（如 K 线页选股）不传该字段时行为不变。
