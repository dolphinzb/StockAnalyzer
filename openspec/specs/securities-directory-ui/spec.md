# Spec: 股票列表页面

**Capability**: securities-directory-ui  
**Status**: Active  
**Last Updated**: 2026-12-11

## Purpose

本规格定义「股票列表」页面（`SecuritiesDirectoryView.vue`）的入口位置、名录字段展示、搜索与筛选交互、分页、三种差异化空态、从名录加入自选与跳转 K 线查看的路径，以及该页面不发起实时行情请求的边界。页面名录只使用本地 `securities` 数据，不触发行情库同步任务；交易日历由独立入口维护。
## Requirements
### Requirement: 系统提供独立的股票列表页面入口

系统 SHALL 在侧边栏提供「股票列表」入口，使用 `ViewId = 'securities-directory'` 与独立页面组件 `SecuritiesDirectoryView.vue`，菜单项位置 MUST 位于「行情库」之前（当前顺序即「形态检测」之后、「行情库」之前）。页面 MUST NOT 依附于「行情库」页作为其子标签。

#### Scenario: 用户进入股票列表页
- **WHEN** 用户点击侧边栏「股票列表」
- **THEN** 系统切换到 `securities-directory` 页面并请求第一页在市证券名录

#### Scenario: 页面不触发行情库同步
- **WHEN** 用户打开股票列表页
- **THEN** 系统只查询名录，不调用 `market:sync:start`、`market:sync:incremental`，也不启动同步状态轮询

### Requirement: 页面展示名录字段与状态

页面 SHALL 以表格展示当前页证券的 `code`、`name`、`exchange`、`listDate`、`delistDate`、状态，其中 `exchange` MUST 显示为「沪 / 深 / 北」，状态 MUST 区分为「在市」与「已退市」。`listDate`、`delistDate` 为空时 MUST 显示占位符而不是编造日期。

#### Scenario: 在市证券行
- **WHEN** 记录 `isActive = true`
- **THEN** 该行状态显示为「在市」，退市日期显示占位符

#### Scenario: 退市证券行
- **WHEN** 记录 `isActive = false`
- **THEN** 该行状态显示为「已退市」，并展示 `delistDate`（若有）

#### Scenario: 日期缺失
- **WHEN** 记录的 `listDate` 为 null
- **THEN** 上市日期列显示 `—`，不显示推算日期

### Requirement: 页面提供搜索、筛选与分页交互

页面 SHALL 提供带标签的关键字搜索框、类型筛选（全部类型/股票/基金）、交易所筛选（全部/沪/深/北）、状态筛选（在市/含退市）与分页器，并在工具行展示当前筛选条件下的结果总数。

- 搜索输入 MUST 防抖 300ms 后才发起请求。
- 任一分页条件以外（关键字、类型、交易所、状态）的筛选变更 MUST 将页码重置为 1。
- 分页器 MUST 允许上一页、下一页与直接跳转页码，并在首页禁用「上一页」、末页禁用「下一页」。
- 每页条数选择器 MUST 位于底部分页器区域，不在顶部筛选工具行。
- 并发请求 MUST 只采纳最后一次请求的响应，过期响应 MUST 被丢弃，不得覆盖较新结果。
- 「清空筛选」MUST 同时重置关键字、类型、交易所与状态，并重新查询第一页。

#### Scenario: 输入关键字检索
- **WHEN** 用户在搜索框输入「浦发」并停止输入 300ms
- **THEN** 页面发起一次查询，页码重置为 1，表格更新为名称包含「浦发」的记录，搜索框内容保持不变

#### Scenario: 切换交易所筛选
- **WHEN** 用户把交易所从「全部」切换为「深」
- **THEN** 页面立即以 `exchange = SZ` 查询第一页，并保持当前关键字与状态筛选

#### Scenario: 切换类型筛选
- **WHEN** 用户把类型从「全部类型」切换为「基金」
- **THEN** 页面立即以 `type = FUND` 查询第一页，并保持当前关键字、交易所与状态筛选

#### Scenario: 清空筛选重置类型
- **WHEN** 用户点击「清空筛选」
- **THEN** 类型回到「全部类型」，关键字、交易所与状态同样重置，并重新查询第一页

#### Scenario: 快速连续输入
- **WHEN** 用户连续输入多个字符，先发请求后返回晚于后发请求
- **THEN** 页面保留最后一次请求的结果，不被较早的响应覆盖

#### Scenario: 翻页
- **WHEN** 用户点击「下一页」
- **THEN** 页面以 `page + 1` 请求同一筛选条件下的数据，表格与结果总数同步更新

#### Scenario: 筛选变更重置页码
- **WHEN** 用户位于第 5 页时修改状态筛选为「含退市」
- **THEN** 页面以 `page = 1` 重新查询

### Requirement: 页面区分空态、筛选无结果与查询失败

页面 SHALL 对以下三种情况给出不同呈现，MUST NOT 用同一空表格混淆：

1. 查询成功但 `total = 0` 且无任何筛选条件 → 「行情库尚未同步」，提供前往「行情库」页的引导。
2. 查询成功但 `total = 0` 且存在筛选条件 → 「无匹配证券」，提供清空筛选的操作。
3. 查询失败 → 展示错误信息与「重试」操作，不清空已有结果之外的误导性文案。

#### Scenario: 未同步行情库
- **WHEN** 页面首次查询返回 `total = 0` 且当前无关键字与筛选
- **THEN** 页面显示「行情库尚未同步」空态，并提供跳转到「行情库」页的按钮

#### Scenario: 筛选无结果
- **WHEN** 页面查询返回 `total = 0` 且当前存在关键字或非默认筛选
- **THEN** 页面显示「无匹配证券」并允许一键清空筛选条件

#### Scenario: 查询失败
- **WHEN** `market:securities:list` 以 rejected promise 返回（如行情库未初始化）
- **THEN** 页面显示错误文本与「重试」按钮，不显示「暂无证券」样式的空态

### Requirement: 名录行可加入自选股

页面 SHALL 为每行提供「加入自选」操作。点击后 MUST 复用 `StockEditor` 弹窗并预填该行证券的代码与名称，买入/卖出阈值 MUST 由用户填写，系统 MUST NOT 写入臆造的默认阈值。当该代码已在自选股中时，该行操作 MUST 显示为「已在自选」并禁用。

#### Scenario: 从名录加入自选
- **WHEN** 用户点击某行「加入自选」
- **THEN** 系统打开新增自选股弹窗，代码与名称已为该行数据，阈值输入框为空，等待用户填写

#### Scenario: 取消加入
- **WHEN** 用户在预填弹窗中点击取消
- **THEN** 自选股列表不新增记录

#### Scenario: 提交加入
- **WHEN** 用户在预填弹窗中填入满足「卖出阈值 > 买入阈值 > 0」的数值并保存
- **THEN** 系统通过既有自选股新增通道写入记录，该行操作切换为「已在自选」

#### Scenario: 已在自选
- **WHEN** 某行的证券代码已存在自选股列表
- **THEN** 该行操作显示「已在自选」且不可点击

### Requirement: 名录行可跳转到 K 线查看页

页面 SHALL 为每行证券提供「查看K线」操作，点击后 MUST 跳转到 `market-kline` 页面并把该行证券代码作为选中代码，使 K 线查看页自动选股并加载该证券数据。该操作 MUST NOT 触发行情库同步，MUST NOT 修改证券名录或自选股数据。

#### Scenario: 从名录跳转到 K 线查看
- **WHEN** 用户在股票列表某行点击「查看K线」
- **THEN** 系统切换到 `market-kline` 页面，选中代码为该行证券代码，页面加载该证券的默认周期与默认复权 K 线

#### Scenario: 跳转不产生写操作
- **WHEN** 用户点击「查看K线」后返回股票列表
- **THEN** 证券名录与自选股列表均未发生变化，未启动任何同步任务

### Requirement: 页面不发起实时行情请求

页面 SHALL 只使用本地名录查询结果渲染，MUST NOT 在加载、翻页或筛选时调用实时行情接口，MUST NOT 展示价格或涨跌幅列。

#### Scenario: 打开页面
- **WHEN** 用户打开股票列表页
- **THEN** 系统仅调用 `market:securities:list`，不调用 `prices:*`、`position:fetch-prices` 或行情源网络接口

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

### Requirement: 页面提供更新股票列表操作
系统 SHALL 在股票列表页头部提供「更新股票列表」按钮，MUST NOT 保留仅重新查询本地库的「刷新」按钮。点击后 MUST 调用 `market:securities:refresh` 一次，等待其完成证券名录与缺失行业的直接更新，然后 MUST 重新查询并刷新表格一次。该操作 MUST NOT 调用 `market:sync:refresh-universe`、`market:sync:start`、`market:sync:incremental`、`market:industry:sync` 或任何同步状态查询通道。页面打开、筛选与翻页 MUST NOT 自动触发该操作。

#### Scenario: 点击更新股票列表
- **WHEN** 用户点击「更新股票列表」
- **THEN** 系统调用一次 `market:securities:refresh`，不调用行情库任务调度或行业状态通道

#### Scenario: 更新期间重复点击
- **WHEN** 更新尚未结束
- **THEN** 按钮处于禁用状态并显示更新中，页面不再发起第二次请求

#### Scenario: 更新完成后刷新一次
- **WHEN** `market:securities:refresh` 返回成功
- **THEN** 页面重新查询本地名录，表格中的名称、上市/退市状态与行业列显示更新后的数据，不再进行额外轮询

#### Scenario: 更新失败
- **WHEN** `market:securities:refresh` 返回失败或抛出异常
- **THEN** 页面展示可读错误提示，原有查询结果保持不变

#### Scenario: 仅打开页面或操作筛选
- **WHEN** 用户打开股票列表页、输入关键字、切换筛选或翻页
- **THEN** 系统只查询本地名录，不调用 `market:securities:refresh` 或任何同步通道

### Requirement: 页面提供更新交易日历操作

系统 SHALL 在股票列表页头部提供「更新交易日历」按钮，与「更新股票列表」并列。点击后 MUST 调用一次 `market:calendar:refresh`，直接下载并更新交易日历；该操作 MUST NOT 调用 `market:sync:start`、`market:sync:refresh-universe`、`market:sync:incremental` 或任何任务调度通道，MUST NOT 重新查询证券名录。更新期间按钮 MUST 禁用并显示更新中，重复点击 MUST NOT 发起第二次请求。结束后 SHALL 显示写入条数或错误，按钮恢复可用。

#### Scenario: 点击更新交易日历
- **WHEN** 用户点击「更新交易日历」
- **THEN** 系统调用一次 `market:calendar:refresh`，不调用任何行情库同步任务通道

#### Scenario: 更新期间重复点击
- **WHEN** 交易日历更新尚未结束
- **THEN** 按钮处于禁用状态，页面不发起第二次请求

#### Scenario: 更新完成
- **WHEN** `market:calendar:refresh` 返回成功
- **THEN** 页面显示写入条数，名录表格不重新查询

#### Scenario: 更新失败
- **WHEN** `market:calendar:refresh` 返回失败
- **THEN** 页面显示可读错误，按钮恢复可用

### Requirement: 更新股票列表时显示不可关闭的进度弹出层
页面 SHALL 在点击「更新股票列表」后显示进度弹出层。更新进行中弹出层 MUST NOT 提供关闭按钮，MUST NOT 因点击遮罩或 ESC 关闭；遮层 MUST NOT 拦截侧边栏导航，用户 SHALL 能切换到其它页面。弹出层 SHALL 显示当前阶段、行业阶段的已处理数与总数、进度条与已用时间。

#### Scenario: 更新进行中
- **WHEN** 用户点击「更新股票列表」且更新尚未结束
- **THEN** 页面显示不可关闭的进度弹出层，侧边栏仍可点击

#### Scenario: 尝试关闭更新中的弹出层
- **WHEN** 用户在更新中点击遮罩或按 ESC
- **THEN** 弹出层保持显示，更新不被取消

#### Scenario: 切换到其它页面
- **WHEN** 用户在更新中点击侧边栏切换到自选股页面
- **THEN** 当前页面卸载，弹出层不显示，更新继续进行

### Requirement: 更新完成后保留结果弹出层
更新完成后弹出层 MUST NOT 自动关闭，SHALL 切换为结果态展示名录总数、行业更新数量与错误信息，并显示「关闭」按钮。用户点击关闭后弹出层消失；此前页面按钮保持禁用直到更新结束，结束后恢复为「更新股票列表」。

#### Scenario: 更新成功结束
- **WHEN** 直连更新成功完成
- **THEN** 弹出层显示成功结果与「关闭」按钮，不自动关闭，页头按钮恢复可用

#### Scenario: 更新失败结束
- **WHEN** 直连更新返回失败
- **THEN** 弹出层显示错误文案与「关闭」按钮，不自动关闭

#### Scenario: 用户手动关闭
- **WHEN** 用户在结果态点击「关闭」
- **THEN** 弹出层消失，后续进入页面不再自动弹出本次结果

### Requirement: 弹出层以步骤清单展示进度
进度弹出层 SHALL 按固定顺序渲染步骤清单，每步显示状态（等待中 / 进行中 / 已完成 / 失败）、标签，以及条数或耗时；顶部 SHALL 显示已完成步骤数与总步骤数、行业处理进度与总用时。当前进行中的步骤 MUST 高亮并显示已运行时间；失败的步骤 MUST 标红并显示错误原因。行业步骤 SHALL 额外显示进度条与 `processed / total`。

#### Scenario: 运行中查看步骤
- **WHEN** 名录来源抓取进行中
- **THEN** 已完成的来源显示条数与耗时，当前来源高亮并显示已运行秒数，后续来源显示等待中

#### Scenario: 单步失败
- **WHEN** 某个来源抓取失败
- **THEN** 该行标红并显示错误，后续步骤继续更新，顶部步骤计数不把失败步骤算作完成

#### Scenario: 行业进度
- **WHEN** 进入行业补齐步骤
- **THEN** 该行显示 `processed / total` 与进度条；没有待补标的时显示已完成且数量为 0

#### Scenario: 完成后保留清单
- **WHEN** 更新完成
- **THEN** 弹出层仍显示完整步骤清单与最终结果，不自动关闭

### Requirement: 股票列表页提供当日停复牌入口与弹窗

系统 SHALL 在股票列表页头部提供始终可见的「当日停复牌」文字链接，点击后 SHALL 打开弹窗。弹窗 MUST 展示最新交易日的当日停牌清单与当日复牌清单，至少包含股票代码、名称、停牌时间、预计复牌时间和停牌原因；复牌清单还 MUST 展示实际复牌日期。弹窗 MUST 展示停牌数、新增停牌数、复牌数、数据状态与最近成功采集时间；清单为空时 MUST 显示明确的空状态。弹窗数据 SHALL 通过 `market:suspension:status` 只读查询，并 SHALL 支持通过 `market:suspension:refresh` 手动刷新；该刷新 MUST NOT 修改 `sync_state` 任务表、MUST NOT 启动任务调度、MUST NOT 注册定时器或轮询。页面打开、筛选、翻页 MUST NOT 自动触发停复牌刷新；重复点击刷新 MUST NOT 发起第二次并发请求。数据状态为 `stale` 或 `unavailable` 时弹窗 MUST 显示警告。行情库管理页 MUST NOT 再提供该入口或弹窗。

#### Scenario: 从股票列表页打开当日停复牌

- **WHEN** 用户点击股票列表页头部的「当日停复牌」链接
- **THEN** 系统打开弹窗并展示最新交易日的停复牌统计、数据状态和清单

#### Scenario: 入口在数据为空时仍可见

- **WHEN** 当日停牌数和复牌数均为零，或停复牌数据状态为 `stale` / `unavailable`
- **THEN** 「当日停复牌」链接仍然显示，点击后弹窗显示明确空状态或数据状态警告

#### Scenario: 展示当日停牌清单

- **WHEN** 最新交易日存在已确认停牌的股票
- **THEN** 弹窗展示这些股票的代码、名称、停牌时间、预计复牌时间和原因

#### Scenario: 展示当日复牌清单

- **WHEN** 最新交易日存在已确认复牌的股票
- **THEN** 弹窗展示这些股票的代码、名称、停牌时间、实际复牌日期和原因

#### Scenario: 手动刷新不触碰任务表

- **WHEN** 用户在弹窗中点击「刷新停复牌数据」且刷新成功
- **THEN** 系统抓取并写入停复牌数据、更新弹窗内容，`sync_state` 中任务状态保持不变，且不启动行情同步任务

#### Scenario: 刷新期间防重

- **WHEN** 刷新停复牌数据尚未完成，用户再次点击刷新按钮
- **THEN** 按钮保持禁用，系统不发起第二次刷新请求

#### Scenario: 页面交互不自动刷新

- **WHEN** 用户打开股票列表页、输入关键字、切换筛选或翻页
- **THEN** 系统不调用 `market:suspension:refresh`

