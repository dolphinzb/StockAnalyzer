## REMOVED Requirements

### Requirement: 系统提供独立的行情库管理页面

**Reason**: 页面所承载的全部能力（全量回填、增量补跑、刷新证券池、失败重试、状态展示）都基于 `sync_state` 任务调度体系；体系下线后页面无业务可承载。
**Migration**: 数据更新改从「K线查看 → 行情更新」tab 发起；名录与日历改从股票列表页发起；停复牌从股票列表页弹窗查询。

### Requirement: 页面展示同步状态

**Reason**: `market:sync:status` 与 `MarketSyncStatus` 删除，状态数据源 `sync_state` 与 `meta.sync_control_state` 不复存在。
**Migration**: 无替代；区间更新通过 `market:kline:update:progress` 事件展示当前批次进度与最终结果。

### Requirement: 页面提供全量回填控制

**Reason**: `market:sync:start` 与任务生成逻辑删除。
**Migration**: 「行情更新」tab 选择全市场 + 在市范围，手工把起始日设为 `1990-01-01` 执行首次建库。

### Requirement: 页面提供增量更新控制

**Reason**: `market:sync:incremental`、`MarketSyncStatus.earliestMissingDate`、`incrementalTaskCount` 等缺口统计删除。
**Migration**: 「行情更新」tab 选择最近区间执行日常补齐；缺口需用户自行判断区间。

### Requirement: 页面提供刷新证券池控制

**Reason**: `market:sync:refresh-universe` 与 `active_codes` / `delisted_codes` 任务删除。
**Migration**: 使用股票列表页「更新股票列表」（`market:securities:refresh`），名录与缺失行业一次完成。

### Requirement: 页面轮询同步状态并及时停止

**Reason**: 页面与其状态轮询组合式函数 `useMarketDataSync` 一并删除。
**Migration**: 无替代；区间更新进度通过事件订阅推送，不轮询。

### Requirement: 页面展示行业覆盖率并支持重试临时失败

**Reason**: 行业覆盖率面板依赖 `security_industry_sync_state` 的旧任务式行业同步；行业补齐现已由名录直连完成，面板随页面删除。
**Migration**: 行业补齐由「更新股票列表」自动完成（无状态直连）；如需手动重刷，使用既有的 `market:industry:sync` 通道，见 `security-industry-data`。

### Requirement: 刷新证券池入口同时触发行业补齐

**Reason**: 刷新证券池任务入口删除。
**Migration**: 「更新股票列表」在同一次调用内完成名录抓取与缺失行业补齐，见 `securities-universe-direct-refresh`。

### Requirement: 页面提供待补任务明细弹窗

**Reason**: `market:sync:pending-tasks` 与待补任务明细删除。
**Migration**: 无替代；缺口不可查询。
