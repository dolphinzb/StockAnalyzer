## Context

`marketDataSyncService.updateKlineRange` 的 `market` 分支当前固定取 `listSecurities(db, { activeOnly: true })`，单只分支只按代码取证券、不限制在市状态，但更新面板的证券搜索写死 `status: 'active'`，且 `selectedCode` / `selectedName` 只在组件初始化时读取 prop，没有跟随图表 tab 的选股变化。因此退市股目前只能通过「行情库」页的全量回填任务批量补数，直连更新通道无法覆盖。

全量回填对退市股的处理是：先执行 `delisted_codes` 市场任务，再用 `listSecurities(db)`（不过滤在市状态）生成 `raw_daily` 任务；退市股在 `collectBarsWithResume` 中不启用缺口续拉，按一次请求处理。本 change 只把这一范围能力平移到直连更新，不引入任务、状态表或调度器。

## Goals / Non-Goals

**Goals:**

- 全市场更新的证券范围可在「在市 / 退市」之间选择，默认在市，行为向后兼容。
- 单只更新允许选择并更新退市证券。
- 图表 tab 当前选中的证券（含退市）在切换到「行情更新」tab 时正确带入更新面板。
- 进度与结果按所选范围统计，复用现有下载、因子、派生线与质量检查逻辑。
- 不创建任务、不写 `sync_state`、不启动调度器。

**Non-Goals:**

- 不删除或改造「行情库」页面的任务机制。
- 不新增「按行业/交易所/板块」等更细的范围筛选。
- 不改变全量回填、增量更新与调度器的既有行为。
- 不提供取消/暂停；退市范围同样按请求执行到结束或失败。
- 不保证数据源对每只退市股都有历史数据；无数据按写入 0 条处理，不视为异常。

## Decisions

### D1：用 `universe` 字段表达范围，不改 `scope` 语义

`scope` 继续表示「全市场 / 单只」，新增 `universe?: 'active' | 'delisted'`（默认 `'active'`），仅在 `scope = 'market'` 时生效。

**备选方案**：把 `scope` 扩成 `market-active | market-delisted | stock`。弃用：会破坏现有枚举与 IPC 契约，且让「单只」与「市场范围」两个正交维度混在一个字段里。

### D2：仓储层增加退市筛选选项

`listSecurities` 的 options 增加 `delistedOnly?: boolean`，SQL 条件为 `WHERE is_active = 0`；与现有 `activeOnly` 互斥，调用方不得同时传 true。保留不传 options 时返回全部证券的现有语义。

**备选方案**：在服务层先取全部再 `filter(!isActive)`。弃用：名录规模虽小，但把筛选条件放回 SQL 更明确，也避免服务层重复实现范围语义。

### D3：请求校验给默认值，页面显式传值

`MarketKlineUpdateRequest` 增加 `universe?: MarketKlineUpdateUniverse`；IPC 校验把缺省值补为 `'active'`，保证旧调用方行为不变。页面只在 `scope = 'market'` 时展示「在市 / 退市」单选，并显式传递所选值。

### D4：单只选择包含退市，并同步图表选中项

更新面板的候选搜索从 `status: 'active'` 改为 `status: 'all'`；同时监听 `selectedCode` / `selectedName` prop，在变化时更新内部选中状态与关键字。监听不覆盖用户正在输入且尚未选择的文本（仅在 prop 值实际变化时写入）。

**备选方案**：只修搜索、不修 prop 同步。弃用：图表 tab 已经支持搜索退市股，用户在图表选中后退到更新 tab 却拿不到该证券，是明显的交互断裂。

### D5：进度与结果复用现有结构

不新增结果字段。全市场进度中的 `total` 直接取本次目标证券数（在市或退市），页面文案按 `universe` 显示「在市证券 / 退市证券」。退市股无数据时 `barsWritten = 0` 且仍计为成功，沿用现有单只区间更新语义。

## Risks / Trade-offs

- [退市股数量多，数据源大量返回空，全市场退市更新耗时增加] → 复用现有批量预取与限速器；空结果只写 0 条，不重试、不判失败。
- [退市股在 `collectBarsWithResume` 中不续拉，可能只拿到第一段数据] → 与全量回填对退市股的语义保持一致，在规格与页面提示中说明「退市证券按单次请求更新」。
- [新增 `universe` 字段后旧调用方未传] → IPC 校验补默认 `'active'`，服务层同样兜底，保持现有行为。
- [面板监听 prop 可能覆盖用户输入] → 只在 prop 值变化时同步，用户手动输入并选择的优先级不变。

## Migration Plan

- 无数据库迁移、无配置迁移。
- 发布后默认行为不变（全市场仍在市）；用户主动切换到「退市」才触发退市范围更新。
- 回滚只需还原代码与类型字段，不涉及存量数据。

## Open Questions

- 无。是否将「退市」范围也用于后续删除行情库页面的收尾，另行立项，不在本 change 内处理。
