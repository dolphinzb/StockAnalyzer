## Why

「K线查看」页的「行情更新」tab 目前只能覆盖在市证券：全市场范围按 `is_active = 1` 选目标，单只搜索也只查在市，导致退市股仍只能依赖「行情库」页的全量回填任务来补数。既然全量回填在结果上已可由直连更新替代，直连通道应同样覆盖退市股，才能彻底摆脱任务机制。

## What Changes

- 「行情更新」tab 的范围选择仍为「全市场 / 单只证券」，全市场范围新增「在市 / 退市」选项，默认「在市」保持现有行为。
- `market:kline:update` 入参新增可选 `universe`（`active | delisted`，默认 `active`），仅对 `scope = 'market'` 生效：
  - `active`：遍历 `is_active = 1` 的证券；
  - `delisted`：遍历 `is_active = 0` 的证券。
- 单只范围允许搜索并选择退市证券，不再只查在市；图表 tab 已选中的证券在切换到「行情更新」tab 时同步带入更新面板。
- 进度与结果按所选范围统计总数、成功/失败数，不改变「不创建任务、不写 `sync_state`、不启动调度器」的既有语义。
- 退市证券沿用与全量回填一致的单次请求语义（不做缺口续拉），写入后照常维护复权因子、周/月线与质量检查。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `market-kline-update`: 全市场更新的证券范围由「仅在市」扩展为「在市 / 退市」可选，请求新增 `universe` 字段；单只更新允许退市证券。
- `market-kline-view`: 「行情更新」面板新增全市场范围的在市/退市选项；单只搜索包含退市证券，并与图表 tab 的选中证券保持同步。

## Impact

- `shared/types/index.ts`：`MarketKlineUpdateRequest` 增加 `universe` 字段与对应类型。
- `electron/ipcValidation.ts`：`market:kline:update` 校验新增可选 `universe` 枚举，缺省 `active`。
- `electron/services/marketDataSyncService.ts`：`updateKlineRange` 的 `market` 分支按 `universe` 选择在市或退市证券。
- `electron/services/marketRepository.ts`：`listSecurities` 增加按退市筛选的能力，供范围选择使用。
- `src/components/MarketKlineUpdatePanel.vue`：新增在市/退市选择；单只搜索改为包含退市；监听图表页传入的选中证券。
- `src/views/MarketKlineView.vue`：确认更新面板能收到当前选中证券（含退市）。
- 测试：IPC 校验默认值与枚举、市场范围按在市/退市选目标、单只退市更新、面板切换与预填行为。
