## MODIFIED Requirements

### Requirement: 系统支持全市场全历史回填

系统 SHALL 支持从 `19900101` 开始对全市场证券发起日线全量回填。系统 MUST 由数据源仅返回上市后的交易日数据，MUST NOT 按 `list_date` 分段发起请求。一次日线任务 MUST 同时产出原始日线、前复权因子与后复权因子，MUST NOT 为同一证券对同一区间重复请求数据源。当日线响应因数据缺口被截断或返回空时，系统 SHALL 按「缺口导航续拉」对尚未覆盖的区间追加请求，追加请求的区间 MUST NOT 与已成功写入的区间重叠。

#### Scenario: 新库首次回填
- **WHEN** 用户首次调用 `market:sync:start` 开始回填
- **THEN** 系统为每只证券生成一个日线任务，起始日期为 `19900101`，该任务产出的 raw/qfq/hfq 结果来自同一批原始日线

#### Scenario: 未上市期间返回空
- **WHEN** 某证券在请求区间早期尚未上市，数据源返回空数据
- **THEN** 系统视为正常结果，不将该任务标记为失败

#### Scenario: 同一证券同一区间只请求一次
- **WHEN** 某证券的日线任务执行全历史回填，且响应一次覆盖到最新交易日
- **THEN** 系统只对该区间发起一次搜狐 `hisHq` 请求，前复权与后复权因子由该请求结果在本地推导，不为复权类型单独发起请求

#### Scenario: 响应被缺口截断时追加请求
- **WHEN** 搜狐响应因长数据缺口截断，末行早于请求终点且未追平最新交易日
- **THEN** 系统从缺口之后第一个有数据的交易日继续请求，追加区间不与已写入区间重叠，最终由多次响应的并集推导因子

### Requirement: 行情库 K 线下载使用搜狐数据源

行情库的全量回填与增量下载 SHALL 使用搜狐 `hisHq` 作为唯一 K 线数据源。系统 MUST NOT 在这些路径中调用 `stock-sdk.getHistoryKline()`，MUST NOT 在搜狐请求失败时改用东方财富数据补齐任务。系统 MAY 调用东方财富 K 线接口作为**日期探针**，仅用于读取「某日之后第一个有数据的交易日」以定位搜狐续拉起点；探针结果 MUST NOT 写入 `kline_daily_raw` 或 `adjust_factors`，MUST NOT 参与因子推导，探针失败 MUST NOT 被记为行情任务失败。证券池、交易日历、名称补全和搜索 SHALL 继续使用 `stock-sdk`。

搜狐 K 线请求 SHALL 使用 `period=d`、`order=A`、`stat=0`、`rt=json`，证券代码 MUST 添加 `cn_` 前缀，响应 MUST 按 GBK 解码。同步服务 MUST 只向适配器请求原始日线（`adjust` 为空），前复权与后复权 MUST 由同步服务基于原始日线与涨跌额/涨跌幅在本地推导；适配器 MUST NOT 承担复权序列生成职责。

#### Scenario: 全量回填使用搜狐
- **WHEN** 用户启动行情库全量回填并下载某证券 K 线
- **THEN** 系统请求搜狐 `hisHq`，不调用 `stock-sdk.getHistoryKline()` 获取 K 线

#### Scenario: 增量下载使用搜狐
- **WHEN** 用户对已有行情库执行增量补跑
- **THEN** 系统使用搜狐 `hisHq` 拉取增量区间日线，并按现有 `last_success_date` 语义推进

#### Scenario: 复权因子在同步服务内派生
- **WHEN** 同步服务执行某证券的日线任务
- **THEN** 复用原始日线响应推导 qfq/hfq 因子，不向搜狐请求复权数据，也不为复权类型发起额外请求

#### Scenario: 搜狐失败不回退
- **WHEN** 搜狐 K 线请求失败且达到最大重试次数
- **THEN** 任务置为 `failed` 并记录错误，系统不改用东方财富 K 线补齐该任务

#### Scenario: 日期探针不参与行情数据
- **WHEN** 系统调用东方财富接口定位续拉起点并得到日期 `d`
- **THEN** 系统仅用 `d` 构造搜狐请求，东方财富返回的 OHLCV MUST NOT 被写入或用于因子推导

#### Scenario: 元数据仍使用 stock-sdk
- **WHEN** 同步服务执行证券池、交易日历、名称补全或搜索
- **THEN** 系统继续使用 `stock-sdk` 的对应能力

### Requirement: 质量异常记录但不阻断导入

系统 SHALL 将检测到的缺口、OHLC 非法、重复、异常价格波动、长期未更新和因子非法写入 `data_quality_issues`。这些异常 MUST NOT 阻断原始数据导入。缺口记录 SHALL 区分原因：本地交易日历有该交易日但搜狐未返回，`detail` 标明为数据源缺失；搜狐与日期探针均无该交易日，`detail` 标明为两源均无。缺口写入 MUST 对同一 `(stock_code, trade_date, issue_type)` 幂等（同键覆盖），MUST NOT 因任务重跑产生重复行；单次任务记录的缺口条数 MUST 受上限约束。

#### Scenario: 记录交易日缺口
- **WHEN** 交易日历存在某交易日但证券当日无日线数据
- **THEN** 系统写入 `gap` 类型质量问题，数据导入继续进行

#### Scenario: 区分缺口原因
- **WHEN** `510090` 在 `2018-09-10` 无日线，而日期探针显示该日有数据
- **THEN** 系统写入 `gap` 且 `detail` 标明「数据源缺失」，不把该日标记为两源均无

#### Scenario: 重复任务不产生重复缺口
- **WHEN** 同一证券的任务因断点停滞被多次重跑
- **THEN** `data_quality_issues` 中同一 `(stock_code, trade_date, 'gap')` 只保留一行

#### Scenario: 记录 OHLC 非法
- **WHEN** 某交易日开盘价高于最低价或低于最高价
- **THEN** 系统写入 `ohlc_invalid` 质量问题，数据导入继续进行

## ADDED Requirements

### Requirement: 日线任务支持缺口导航续拉

系统 SHALL 在日线响应为空或早于请求终点时就地续拉，直到追平最新交易日或耗尽预算。续拉请求的起点 MUST 是「有数据的交易日」：日线响应为空时，系统 SHALL 使用日期探针得到 `cursor` 之后第一个有数据的交易日并以其为起点；若该日搜狐仍返回空，系统 SHALL 把探针指针推进到下一个候选日期。系统 MUST NOT 通过在起点之前回退若干天来规避空响应。追平判定 MUST 以「响应最后一根日线等于最新交易日」为准，续拉起点等于最新交易日时系统 SHALL 再请求一次，MUST NOT 因起点与终点重合而跳过该日。单只证券的单次任务 SHALL 受续拉请求次数预算与逐日降级窗口预算约束；退市证券（`is_active = 0`）MUST NOT 进入续拉。

#### Scenario: 跨缺口续拉
- **WHEN** 某证券请求 `[20180814, 最新交易日]` 返回空
- **THEN** 系统以探针给出的第一个有数据交易日（如 `2018-09-12`）为起点再次请求搜狐，并把响应写入

#### Scenario: 探针日搜狐仍为空
- **WHEN** 探针给出的日期东方财富有数据但搜狐返回空（如 `510090 / 2018-09-10`）
- **THEN** 系统把指针推进到探针轴上的下一个日期，不重复请求同一天，也不因该日为空而判定任务失败

#### Scenario: 追平后结束
- **WHEN** 某次续拉响应的最后一行等于最新交易日
- **THEN** 系统停止续拉，把 `last_success_date` 推进到该日

#### Scenario: 起点与最新交易日重合仍需请求
- **WHEN** 续拉起点恰好等于最新交易日（例如上一根日线就是前一交易日）
- **THEN** 系统仍对该日发起一次请求，只有确认该日无数据后才结束续拉

#### Scenario: 当日行情尚未发布
- **WHEN** 最新交易日就是当天，且搜狐与日期探针都还没有当天数据
- **THEN** 系统 MUST NOT 记录该日为缺口，MUST NOT 推进 `last_success_date`（保持前一交易日），等待用户下次运行

#### Scenario: 确认没有更多可取得数据
- **WHEN** 日期探针确认缺口之后已无任何有数据的交易日（如长期停牌或已终止交易）
- **THEN** 系统为剩余区间记录缺口，并把断点推进到最新交易日，避免每次运行重复探测同一缺口

#### Scenario: 预算耗尽
- **WHEN** 单只证券的续拉请求次数或逐日探测窗口超过预算仍未追平最新交易日
- **THEN** 系统停止续拉，为剩余区间记录缺口并保留断点，任务不标记为失败

### Requirement: 断点停滞的成功任务可自愈

同步服务启动时 SHALL 识别断点停滞的日线任务：`data_kind = 'raw_daily'`、`status = 'success'`、`last_success_date` 落后最新交易日超过阈值，且库内该证券最后一根日线日期等于 `last_success_date`。识别范围 MUST 仅包含在市证券（`is_active = 1`）；退市证券的最后一根日线本就停在退市日，MUST NOT 被重置。命中的任务 SHALL 被置为 `pending` 并保留原 `last_success_date`，由下一次「开始/继续」执行续拉补齐；系统 MUST NOT 清空断点，MUST NOT 删除已写入的日线、因子或派生周期。

#### Scenario: 启动时自愈卡死任务
- **WHEN** 某基金 `last_success_date = 2018-08-13`、库内最后一根日线也是 `2018-08-13`，而最新交易日为 `2026-12-02`
- **THEN** 服务启动后该任务变为 `pending`，用户点击「开始/继续」时从 `2018-08-13` 之后续拉补齐

#### Scenario: 已追平任务不被重置
- **WHEN** 某任务的 `last_success_date` 等于最新交易日
- **THEN** 系统保持其 `success` 状态，不重复置为 `pending`

#### Scenario: 自愈不删除数据
- **WHEN** 自愈把任务置为 `pending`
- **THEN** 该证券已有的 `kline_daily_raw`、`adjust_factors` 与派生周期保持不变
