## ADDED Requirements

### Requirement: 名录返回项包含行业字段

系统 SHALL 在证券名录列表项的每个结果中包含 `industry` 字段，值为该标的当前行业分类；未同步或无行业时 MUST 为 `null`。新增该字段 MUST NOT 改变既有筛选、排序与分页行为。

#### Scenario: 已同步标的返回行业
- **WHEN** 查询一只行业为「食品饮料-饮料-白酒」的证券
- **THEN** 返回项中 `industry` 为 `"食品饮料-饮料-白酒"`

#### Scenario: 未同步标的返回 null
- **WHEN** 查询一只尚未同步行业的证券
- **THEN** 返回项中 `industry` 为 `null`，查询仍正常成功

#### Scenario: 筛选与分页不受影响
- **WHEN** 以关键字与交易所筛选并翻到第 2 页
- **THEN** 返回条数与 `total` 与新增行业字段前一致
