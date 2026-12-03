## 1. 类型与入参契约

- [x] 1.1 `shared/types/index.ts` 新增 `SecuritiesTypeFilter = 'ALL' | 'STOCK' | 'FUND'`，`SecuritiesDirectoryQuery` 增加可选 `type`
- [x] 1.2 `electron/ipcValidation.ts` 的 `marketSecuritiesList` 增加 `type: v.optional(v.enumOf('query.type', ['ALL', 'STOCK', 'FUND']), 'ALL')`
- [x] 1.3 `tests/unit/ipcValidation.test.ts` 补：合法枚举通过、`type` 缺省填 `ALL`、非法值返回 `INVALID_INPUT`

## 2. 查询层

- [x] 2.1 `electron/services/marketRepository.ts` 的 `searchSecurities()` 读取 `query.type ?? 'ALL'`，非 `ALL` 时追加 `type = ?` 条件，与现有条件按 AND 组合
- [x] 2.2 `tests/unit/securitiesDirectory.test.ts` 补：仅基金、仅股票、`type` 与交易所/状态组合、`total` 与条件一致、缺省 `ALL` 不过滤

## 3. 页面

- [x] 3.1 `src/views/SecuritiesDirectoryView.vue` 增加 `type` 响应式状态与 `onTypeChange()`（切换后 `page = 1`）
- [x] 3.2 工具行增加「类型」下拉（全部类型/股票/基金），位置在关键字与交易所之间
- [x] 3.3 查询请求带上 `type`；`hasFilters` 计入 `type !== 'ALL'`；`clearFilters()` 重置类型为 `ALL`

## 4. 验证

- [x] 4.1 运行 `npm test` 与 `npm run typecheck`（含 electron 侧 `tsc`），确认新增与既有用例全部通过
  - 结果：`npm test` 85 个文件 / 697 用例全绿；`vue-tsc --noEmit` 与 electron 侧 `tsc -p tsconfig.node.json --noEmit` 均无错误
- [x] 4.2 运行 `openspec validate add-securities-type-filter --strict`，确认规格无校验错误
- [x] 4.3 手工回归：名录页切换「基金」只剩基金、切换「股票」只剩股票；与交易所/状态/关键字组合生效；切换后回到第 1 页；「清空筛选」把类型恢复为「全部类型」
