## ADDED Requirements

### Requirement: 直连更新过程推送只读进度事件
`market:securities:refresh` 在执行期间 SHALL 通过 `market:securities:refresh:progress` 向调用方推送只读进度事件。事件 MUST 包含 `stage`（`universe` / `industry` / `done`），行业阶段 MUST 包含已处理数与总数，完成阶段 MUST 包含最终结果。该事件 MUST NOT 写入任何数据库表，MUST NOT 提供取消或持久化状态的能力。

#### Scenario: 名录阶段与行业阶段
- **WHEN** 直连更新依次进入名录抓取与行业下载
- **THEN** 系统先推送 `stage = universe` 事件，再推送若干 `stage = industry` 事件且带 `processed` 与 `total`

#### Scenario: 完成事件
- **WHEN** 名录与行业全部处理完成或名录抓取失败
- **THEN** 系统推送 `stage = done` 事件，成功时带 `total` / `active` / `industryUpdated`，失败时带错误信息

#### Scenario: 进度事件不产生副作用
- **WHEN** 进度事件被推送和订阅
- **THEN** `sync_state` 与 `security_industry_sync_state` 均不发生变化，且不产生可取消的任务
