## ADDED Requirements

### Requirement: 场内基金与股票使用同一套日线回填与增量任务

系统 SHALL 对 `securities` 中所有 `is_active = 1` 的证券（包括 `type = FUND` 的场内基金）以相同方式生成 `raw_daily` 任务。系统 MUST NOT 因证券类型为基金而跳过任务生成、全量回填、刷新证券池补建或手动增量更新。`sync_state.data_kind` MUST NOT 因基金新增专属枚举；基金任务的断点推进、除权除息判定、复权因子派生、周/月派生、停牌分类、批量预取与失败重试语义 MUST 与股票一致。

#### Scenario: 刷新证券池后基金获得全量任务
- **WHEN** 证券池同步后 `securities` 新增 `588000`（`type = FUND`、`is_active = 1`），用户点击「全量回填」或「刷新证券池」
- **THEN** 系统为 `588000` 生成 `588000:raw_daily` 任务，并从 `19900101` 开始下载全历史原始日线

#### Scenario: 基金纳入手动增量更新
- **WHEN** `588000:raw_daily` 的 `last_success_date` 早于最新交易日，用户点击「增量更新」
- **THEN** 系统按 `last_success_date` 的下一交易日到最新交易日为 `588000` 补跑，请求区间额外包含前一交易日用于因子判定

#### Scenario: 基金任务失败不影响股票
- **WHEN** 某只基金在搜狐 `hisHq` 返回空数据或达到重试上限而任务失败
- **THEN** 该基金沿用现有单证券失败语义，其它股票与基金的任务状态、断点与行情数据保持不变

#### Scenario: 退市基金不参与增量
- **WHEN** 增量扫描到 `is_active = 0` 的基金证券
- **THEN** 系统按退市证券既有规则跳过，不为其生成增量任务
