## MODIFIED Requirements

### Requirement: 批量响应按证券拆分并保留因子判定数据

系统 MUST 按响应条目的 `code` 字段把 `hq` 拆分到对应证券，MUST NOT 将多个证券的 `hq` 合并为同一序列。每个任务从缓存序列中取自身 `[previousTradingDay(firstMissingDate), latestTradeDate]` 子集；写入时仍以 `firstMissingDate` 为起点，前一交易日 bar 只用于因子推导。顶层 `{}` 或请求 code 未在响应中出现 MUST 视为该证券本批无数据，MUST NOT 使整批失败；`status=2 non-existent` MUST 跳过；其它非 0 状态 MUST 只跳过该条目并保留同批其它证券的数据，MUST NOT 使整批失败。被跳过或被判定无数据的证券沿用既有续拉/单股回退路径。

#### Scenario: 多证券响应按 code 拆分
- **WHEN** 一次批量响应包含 `cn_600519` 与 `cn_000001` 两个条目
- **THEN** 系统分别缓存两只证券的日线序列，MUST NOT 把两者的 `hq` 合并为同一序列

#### Scenario: 保留区间前一交易日的因子判定数据
- **WHEN** 某证券写入起点为 `2026-11-18`，而所在批的请求起点为 `2026-11-17`
- **THEN** 该证券仍能使用 `2026-11-17` 的 bar 判定首日除权除息，且该 bar 不作为新增日线写入

#### Scenario: 空响应与缺失代码不失败整批
- **WHEN** 批量响应顶层为 `{}`，或某个请求 code 未出现在响应中
- **THEN** 该证券视为本批无数据，整批不因此失败，断点推进沿用现有「无 bar 则推进到终点」语义

#### Scenario: 异常条目只跳过自身
- **WHEN** 批量响应中某条目 `status` 非 0 且不是 `non-existent`，同批其它条目为 `status=0`
- **THEN** 系统只跳过该异常条目，同批其它证券的 `hq` 仍正常缓存并写入；被跳过的证券按本批无数据处理，走既有续拉/单股回退
