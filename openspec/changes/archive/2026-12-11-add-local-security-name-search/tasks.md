## 1. 纯逻辑工具与单测

- [x] 1.1 新增 `src/utils/tradeStockSearch.ts`：导出 `TRADE_SECURITY_CANDIDATE_LIMIT = 20`、`buildTradeSecuritySearchQuery(keyword)`（去空白 + `status: 'all'` + `page: 1` + `pageSize: 20`）、`pickSecurityCandidate(items, keyword)`（代码完全相等优先 → 唯一候选 → `null`）
- [x] 1.2 新增 `tests/unit/tradeStockSearch.test.ts`：覆盖查询参数（空白关键字、`status`/`page`/`pageSize` 取值）、精确代码命中优先于唯一候选、名称关键字唯一命中、多候选返回 `null`、无候选返回 `null`
- [x] 1.3 运行 `npx vitest run tests/unit/tradeStockSearch.test.ts`，全部通过

## 2. 交易记录表单改造

- [x] 2.1 `src/components/TradeEditor.vue` 移除 `window.positionApi.getStockName` 调用与 `isLoadingStockName`，改为 `window.marketDataAPI.listSecurities` 查询本地名录（`declare global` 中补充可选 `marketDataAPI`）
- [x] 2.2 实现输入去抖检索（250ms）与序号丢弃过期响应，失焦时取消挂起的定时器，避免列表在无焦点时展开
- [x] 2.3 渲染候选列表：代码、名称、交易所，`isActive = false` 显示「退市」；候选项用 `@mousedown.prevent` 选择以规避 blur 竞态；输入框重新聚焦且已有候选时重新展开
- [x] 2.4 实现选中与回填：点击候选回填代码+名称并收起；回车在列表展开时优先选中（精确 → 唯一）；失焦/回车按 `resolveStockName` 回填（精确只补名称、唯一候选补代码+名称、多候选不改写）
- [x] 2.5 编辑态（存在 `record`）与空输入短路，不发起检索、不改写名称；查询失败仅 `console.error` 并清空候选，不阻断保存
- [x] 2.6 保持股票名称输入框可手工编辑与既有表单校验规则不变，并在代码输入框下补充「输入代码或名称，从本地证券名录中选择」提示

## 3. 校验与回归

- [x] 3.1 运行 `npm run typecheck`，无新增类型错误
- [x] 3.2 运行 `npm test`，既有用例无回归
- [x] 3.3 手测：输入 `6005` 出现候选并点选回填；输入 `600519` 失焦仅补名称；输入 `银行` 多候选不自动改写；清空名录后手填名称仍可保存；编辑历史交易不触发检索且名称不变
- [x] 3.4 运行 `npx openspec validate add-local-security-name-search --strict`，校验通过
