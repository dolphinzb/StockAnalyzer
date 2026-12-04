## REMOVED Requirements

### Requirement: 系统支持A股和基金的K线数据下载
**Reason**: 自选股 K 线数据源统一到行情库 `market_data.db`，业务库 `kline_daily/weekly/monthly` 不再由本应用写入，自选股侧不再需要任何 K 线下载能力。
**Migration**: 改由「行情数据」页的全市场同步（`market-data-sync`）维护 K 线；自选股图表消费同步结果。

### Requirement: 证券代码验证逻辑
**Reason**: 该验证只服务于下载入参校验，下载入口删除后无调用场景。
**Migration**: 无需迁移，行情库的证券池由 `market-data-universe` 维护。

### Requirement: 错误提示信息更新
**Reason**: 提示文案属于下载流程的错误反馈，随下载能力一并移除。
**Migration**: 无数据场景改由 `watchlist-kline-source` 的空状态提示承担。

### Requirement: stock-sdk 兼容性
**Reason**: `stock-sdk` 的 K 线接口仅被自选股下载链路使用，链路删除后该兼容层无存在意义。
**Migration**: 行情库数据源为搜狐 `hisHq`，见 `market-data-sync`。

### Requirement: 自选股页面批量K线下载入口
**Reason**: 批量下载入口整体移除。
**Migration**: 用户改在「行情数据」页执行全市场同步。

### Requirement: 批量下载弹窗的自选股多选
**Reason**: 批量下载弹窗删除。
**Migration**: 无。

### Requirement: 批量下载参数选择与校验
**Reason**: 批量下载弹窗与参数校验删除。
**Migration**: 无。

### Requirement: 批量下载的串行执行与逐只进度反馈
**Reason**: 批量下载执行体与逐只进度事件（`kline:batch-progress`）删除。
**Migration**: 全市场同步的进度由「行情数据」页展示。

### Requirement: 批量下载任务互斥
**Reason**: 批量下载任务不存在，互斥约束失去对象。
**Migration**: 无。

### Requirement: 批量下载的参数与证券代码预校验
**Reason**: 批量下载入参预校验随入口删除。
**Migration**: 无。

### Requirement: 批量下载结果判定与数据刷新
**Reason**: 批量下载结果汇总与 `kline:updated` 刷新事件删除。
**Migration**: 数据刷新改由用户重新进入页面或重新选股触发。

### Requirement: 单只下载支持K线周期选择
**Reason**: 单只下载弹窗删除。
**Migration**: 图表周期切换仍由 `kline-period-switch` 定义，直接读行情库。

### Requirement: 手动下载结果的周期明细展示
**Reason**: 单只下载结果展示随弹窗删除。
**Migration**: 无。

### Requirement: 批量下载支持周期多选与全选
**Reason**: 批量下载弹窗删除。
**Migration**: 无。

### Requirement: 下载日期范围默认沿用当日
**Reason**: 下载日期范围控件随下载能力删除。
**Migration**: 无。

### Requirement: IPC 契约透传周期
**Reason**: `kline:download` / `kline:download-batch` 通道删除，透传契约失去载体。
**Migration**: 图表读取的周期契约见 `watchlist-kline-source`。

### Requirement: 未完成周期的覆盖写入
**Reason**: `saveKlineData` 删除，业务库不再有周/月覆盖写入语义。
**Migration**: 未完成周期由行情库 `is_final` 标记表达，见 `market-data-storage`。

### Requirement: 自动下载按周期分层处理
**Reason**: 日终自动下载任务整体删除。
**Migration**: 全市场日线同步与周/月派生由 `market-data-sync` 承担。

### Requirement: 自动下载的起始日期取库内最新交易日
**Reason**: 增量断点计算依赖业务库 `getLatestTradeDates`，该函数随下载能力删除。
**Migration**: 行情库同步的断点由 `sync_state` 维护。

### Requirement: 自动下载的结束日期取最近交易日
**Reason**: 自动下载终点计算删除。
**Migration**: 交易日判定迁至独立交易日工具，日历取自行情库 `trading_calendar`。

### Requirement: 自动下载调度最小间隔保护
**Reason**: 自动下载调度器删除，无重复排程风险。
**Migration**: 无。

### Requirement: 启动时补齐当日未完成的 K 线
**Reason**: 启动补跑 `runStartupCatchUp` 删除。
**Migration**: 行情同步的中断恢复由 `recoverInterruptedMarketSync` 承担。

### Requirement: 增量下载的正确性边界
**Reason**: 自选股增量下载不再存在。
**Migration**: 行情库增量与缺口续拉的边界由 `market-data-sync` 定义。
