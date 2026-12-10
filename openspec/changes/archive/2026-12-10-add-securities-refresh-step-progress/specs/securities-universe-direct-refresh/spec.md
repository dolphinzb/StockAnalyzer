## ADDED Requirements

### Requirement: 直连更新推送结构化步骤进度
`market:securities:refresh` 的进度事件 SHALL 包含完整 `steps` 快照。步骤 MUST 覆盖上交所名录、深交所名录、北交所名录、上交所基金名录、深交所基金名录、SDK 代码列表、上交所退市清单、深交所退市清单、北交所退市兜底、写入名录与补齐行业。每步 MUST 包含 `id`、`label`、`status`，完成或失败时 MUST 包含耗时，抓取或行业步骤 MUST 包含已处理数量，失败时 MUST 包含错误信息。

#### Scenario: 单步完成
- **WHEN** 某个名录来源抓取成功
- **THEN** 该步骤从 `running` 变为 `done`，并带有本次条数与耗时

#### Scenario: 单步失败
- **WHEN** 某个名录来源抛错或返回空结果
- **THEN** 该步骤标记为 `failed` 并带错误信息，其它步骤继续执行

#### Scenario: 合并写入
- **WHEN** 名录来源处理结束并写入 `securities`
- **THEN** `merge` 步骤标记为 `done` 并带最终总数；若全部来源失败则标记为 `failed`

#### Scenario: 行业步骤无待补
- **WHEN** 行业补齐发现没有缺失行业的个股
- **THEN** 行业步骤标记为 `done`，数量为 0，并显示无需补齐
