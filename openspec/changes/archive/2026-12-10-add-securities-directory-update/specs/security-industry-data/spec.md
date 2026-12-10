## ADDED Requirements

### Requirement: 股票列表更新触发的行业补齐为无状态直连写入
本要求仅适用于股票列表页「更新股票列表」所触发的行业补齐；既有 `market:industry:sync` 通道的行为不变。系统 SHALL 在证券名录更新完成后，直接从 `securities` 表读取 `type = 'STOCK' AND industry IS NULL` 的标的，逐只下载行业并写回 `securities` 的 `industry`、`industry_source`、`industry_synced_at` 列。该路径 MUST NOT 读写 `security_industry_sync_state` 表，MUST NOT 创建任务、MUST NOT 维护重试队列或断点、MUST NOT 提供状态查询与取消接口。

#### Scenario: 只补齐本地缺失行业
- **WHEN** 股票列表更新完成且库中存在行业为空的个股
- **THEN** 系统只请求这些个股，把行业原文与来源 `eastmoney-f10` 写入 `securities`，并返回本次写入条数

#### Scenario: 不读写行业状态表
- **WHEN** 直连行业补齐执行成功或某只标的失败
- **THEN** `security_industry_sync_state` 表不发生任何插入或更新，失败标的仅记录日志，不产生 `failed` / `skipped` 状态

#### Scenario: 失败标的下次自然重试
- **WHEN** 某只标的因网络或响应异常未写入行业
- **THEN** 其 `industry` 保持为空，下一次「更新股票列表」时再次被纳入请求

#### Scenario: 接口确认无行业
- **WHEN** 行业接口正常返回但行业字段为空或为占位值
- **THEN** 系统不写入推测行业，记录日志，该标的因行业仍为空可能在下次更新中被再次请求

#### Scenario: 基金不参与直连补齐
- **WHEN** 库中存在 `type = 'FUND'` 的证券
- **THEN** 系统不为其发起行业请求，也不写入行业字段
