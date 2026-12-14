## REMOVED Requirements

### Requirement: 刷新证券池后自动补齐新增标的的行业

**Reason**: 「刷新证券池」是 `market:sync:refresh-universe` 任务入口的表述；该入口随任务调度体系下线，行业补齐已由股票列表页的直连路径统一承担。
**Migration**: 用户在股票列表页点击「更新股票列表」，同一次调用内完成名录抓取与缺失行业补齐，见 `security-industry-data` 的「股票列表更新触发的行业补齐为无状态直连写入」。
