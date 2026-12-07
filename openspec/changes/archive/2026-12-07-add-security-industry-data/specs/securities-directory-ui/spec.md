## ADDED Requirements

### Requirement: 名录列表展示行业列

页面 SHALL 在名录表格中展示「行业」列，值取列表项的 `industry` 字段；为空时 SHALL 显示破折号。新增列 MUST NOT 改变既有的筛选、排序与分页交互，窄屏下表格 SHALL 保持横向滚动而不压缩其他列。

#### Scenario: 有行业时显示行业名
- **WHEN** 某行证券的 `industry` 为「半导体」
- **THEN** 该行行业列显示「半导体」

#### Scenario: 无行业时显示破折号
- **WHEN** 某行证券的 `industry` 为 `null`
- **THEN** 该行行业列显示「—」

#### Scenario: 新增列不影响既有交互
- **WHEN** 用户切换筛选条件或翻页
- **THEN** 行为与新增列之前一致
