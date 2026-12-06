# kline-technical-indicators Specification

## Purpose
TBD - created by archiving change add-kline-technical-indicators. Update Purpose after archive.
## Requirements
### Requirement: 指标覆盖范围与槽位

系统 SHALL 支持主图叠加指标 MA（多条均线）与 BOLL（中轨 + 上轨 + 下轨），以及副图指标 MACD、KDJ、RSI。副图窗格 MUST 最多 2 个，同一指标 MUST NOT 占据多个窗格。

主图叠加指标 MUST 参与主图价格轴范围计算；副图指标 MUST NOT 参与主图价格轴范围计算。

#### Scenario: 默认状态

- **WHEN** 用户首次打开 K 线图（无历史配置）
- **THEN** 主图显示 MA5/MA10/MA20/MA60，BOLL 隐藏，成交量下方显示 1 个 MACD 副图

#### Scenario: 开启两个副图

- **WHEN** 用户在指标设置中把 KDJ 加入副图且当前副图已有 MACD
- **THEN** 图表显示 MACD 与 KDJ 两个副图窗格，主图、成交量、两个副图自下而上排列，各自独立纵轴

#### Scenario: 拒绝第三个副图

- **WHEN** 副图已有 MACD 与 KDJ，用户再尝试加入 RSI
- **THEN** 系统拒绝该操作并提示副图最多 2 个，当前副图组合保持不变

#### Scenario: 副图不影响主图价格轴

- **WHEN** 副图 KDJ 的数值范围为 0~100，而当前可见 K 线价格在 10~12 元
- **THEN** 主图价格轴仍按 10~12 元区间绘制，不因副图数值被拉伸

### Requirement: 指标参数可配置并持久化

系统 SHALL 允许用户在指标设置中配置并持久化以下参数：MA 线条（天数、颜色、可见性）、BOLL（`period`、`multiplier`）、MACD（`fast`、`slow`、`signal`）、KDJ（`period`、`kPeriod`、`dPeriod`）、RSI（1~3 个周期）。

参数取值范围 MUST 为：

- MACD：`fast` 2~200、`slow` 3~300、`signal` 2~100，且 MUST 满足 `fast < slow`
- KDJ：`period` 2~200、`kPeriod` 2~100、`dPeriod` 2~100
- RSI：每个周期 2~250 的整数，同一配置内 MUST NOT 重复
- BOLL：`period` 2~250、`multiplier` 0.1~5
- MA：1~8 条，每条天数 2~250 的整数且不重复

非法值 MUST 被拒绝且不写入配置；渲染层校验只能作为即时提示，主进程 MUST 在执行 `config:set` 时按同一规则再次校验。保存失败时界面 MUST 回滚到保存前的配置。

#### Scenario: 修改 MACD 参数后重开生效

- **WHEN** 用户把 MACD 从 12/26/9 改为 5/35/5 并保存，然后关闭并重新打开 K 线图
- **THEN** 副图按 5/35/5 计算并绘制，设置弹窗回显 5/35/5

#### Scenario: 拒绝 fast 不小于 slow

- **WHEN** 用户把 MACD 的 `fast` 设为 30、`slow` 设为 20 并保存
- **THEN** 系统拒绝保存并提示 `fast` 必须小于 `slow`，配置保持原值

#### Scenario: 拒绝重复的 RSI 周期

- **WHEN** 用户把 RSI 周期配置为 12/12/24
- **THEN** 系统拒绝保存并提示周期不可重复

#### Scenario: 保存失败回滚

- **WHEN** 主进程返回配置保存失败
- **THEN** 界面恢复为保存前的指标参数，并展示失败原因

### Requirement: 旧 MA 配置读取迁移

当配置中不存在 `indicators` 段时，系统 SHALL 使用既有 `ma.lines` 作为 `indicators.ma`，其余指标取默认值；当 `indicators` 与 `ma` 同时存在时 MUST 以 `indicators` 为准。

迁移 MUST NOT 改变用户已保存的 MA 线条顺序、颜色与可见性；`ma.lines` 为脏数据时 MUST 回落到默认 MA 配置，MUST NOT 导致启动失败。

#### Scenario: 旧配置升级

- **WHEN** 读取到旧配置 `{ ma: { lines: [{ period: 12, color: '#ffffff', visible: false }] } }` 且无 `indicators`
- **THEN** 迁移后 `indicators.ma.lines` 与旧值完全一致，`subPanes` 为默认的 `['macd']`，MACD/KDJ/RSI/BOLL 使用默认参数

#### Scenario: 新旧配置并存

- **WHEN** 配置中同时存在 `ma.lines` 与 `indicators.ma.lines`
- **THEN** 系统使用 `indicators.ma.lines`，忽略旧 `ma.lines`

#### Scenario: 旧 MA 数据损坏

- **WHEN** 旧配置的 `ma.lines` 含非法天数或非十六进制颜色
- **THEN** `indicators.ma` 回落到默认 5/10/20/60，应用正常启动

### Requirement: EMA 与 MACD 计算口径

系统 SHALL 按以下口径计算 EMA 与 MACD：

- `EMA(n)`：`α = 2/(n+1)`，以序列首个有效值为种子，之后 `e_t = α·x_t + (1−α)·e_{t−1}`；首个有效值起即有输出，不存在预热期。
- `DIF = EMA(close, fast) − EMA(close, slow)`。
- `DEA = EMA(DIF, signal)`，以首个有效 `DIF` 为种子。
- `HIST = 2 × (DIF − DEA)`。

三条序列 MUST 与 K 线等长，无法计算的位点为 `null`。序列中出现 `null` / 非有限值时 MUST 重置递推状态，断点后以新的首个有效值为种子重新开始。

#### Scenario: EMA 初值取首个有效收盘价

- **WHEN** 收盘价序列为 `[10, 11, 12]` 且 `period = 2`
- **THEN** EMA 输出约为 `[10, 10.6667, 11.5556]`，第一根即有值

#### Scenario: MACD 柱为两倍差值

- **WHEN** 收盘价序列为 `[10, 11, 12, 13]`，`fast = 2`、`slow = 3`、`signal = 2`
- **THEN** `HIST` 各点约为 `[0, 0.1111, 0.1297, 0.1018]`，且每点等于 `2 × (DIF − DEA)`

#### Scenario: 断点重置递推

- **WHEN** 收盘价序列中间出现 `null`
- **THEN** 断点及其后至新种子建立前的 `DIF/DEA/HIST` 为 `null`，不会沿用断点前的 EMA 状态

### Requirement: KDJ 计算口径

系统 SHALL 按以下口径计算 KDJ：

- `RSV = (C − LLV(Low, period)) / (HHV(High, period) − LLV(Low, period)) × 100`；分母为 `0` 时 `RSV` 取 `0`。
- `K = 2/3 × K_prev + 1/3 × RSV`，`D = 2/3 × D_prev + 1/3 × K`，`J = 3K − 2D`。
- `K` 与 `D` 的初值 MUST 为 `50`，从第 `period` 根 K 线起输出；前 `period − 1` 根为 `null`。
- 序列中出现 `null` / 非有限值时 MUST 重置 `K/D` 到 `50` 并重新预热。

#### Scenario: 平滑系数与初值

- **WHEN** 使用 `period = 3`、`kPeriod = 3`、`dPeriod = 3`，第一根可计算的 K 线满足 `High = Low = C`（分母为 0）
- **THEN** 该点 `RSV = 0`、`K = 33.3333`、`D = 44.4444`、`J = 11.1111`

#### Scenario: 预热期为 null

- **WHEN** K 线不足 `period` 根
- **THEN** `K/D/J` 全部为 `null`，不输出误导性数值

#### Scenario: 断点后回到初值

- **WHEN** K 线序列中间出现 `null`
- **THEN** 断点后重新以 `K = D = 50` 预热，不沿用断点前的 `K/D`

### Requirement: RSI 计算口径

系统 SHALL 使用 Wilder 平滑计算 RSI：

- 首个值出现在第 `period` 根，`avgGain` / `avgLoss` 取前 `period` 根涨跌的简单平均值。
- 之后 `avg_t = (avg_{t−1} × (period − 1) + current) / period`。
- `RSI = 100 − 100 / (1 + avgGain / avgLoss)`。
- `avgLoss = 0` 且 `avgGain > 0` 时 `RSI = 100`；两者均为 `0` 时 `RSI = 50`。
- 多周期配置中每个周期 MUST 独立计算并各输出一条与 K 线等长的序列；`null` 处 MUST 重置递推状态。

#### Scenario: 首个值用简单平均

- **WHEN** 收盘价序列为 `[10, 12, 11]` 且 `period = 2`
- **THEN** 前两个点为 `null`，第三个点 `RSI ≈ 66.6667`（`avgGain = 1`、`avgLoss = 0.5`）

#### Scenario: 只涨不跌取 100

- **WHEN** 收盘价序列为 `[10, 11, 12]` 且 `period = 2`
- **THEN** 第三个点 `avgLoss = 0` 且 `avgGain > 0`，`RSI = 100`

#### Scenario: 无涨无跌取 50

- **WHEN** 某一根起 `avgGain = 0` 且 `avgLoss = 0`
- **THEN** 该点 `RSI = 50`，不输出 `NaN`

#### Scenario: 多周期独立输出

- **WHEN** RSI 配置为 `[6, 12, 24]`
- **THEN** 输出三条等长序列，`period = 24` 的前 23 个点为 `null`

### Requirement: BOLL 计算口径

系统 SHALL 按以下口径计算 BOLL：

- `MID = MA(close, period)`。
- `STD` 为该窗口内 `period` 个有效收盘价的总体标准差（除以 `period`）。
- `UP = MID + multiplier × STD`，`LOW = MID − multiplier × STD`。
- 窗口内有效收盘价不足 `period` 个时，`MID/UP/LOW` 均为 `null`（与 MA 窗口语义一致）。

#### Scenario: 三条轨道数值

- **WHEN** 收盘价序列为 `[1, 2, 3]`，`period = 3`、`multiplier = 2`
- **THEN** `MID = 2`、`UP ≈ 3.6330`、`LOW ≈ 0.3670`

#### Scenario: 预热期为 null

- **WHEN** K 线数量少于 `period`
- **THEN** `MID/UP/LOW` 全部为 `null`

### Requirement: 图表窗格布局

系统 SHALL 按副图数量动态分配图表高度，并在存在副图时按权重划分：主图 6、成交量 1.2、每个副图 2.4，日期轴固定 30 像素。

不存在副图时 MUST 保持改造前的布局比例（主图 70%、成交量 20%、日期轴 10% 区域），MUST NOT 因本能力引入任何像素级位移。

副图之间 MUST 以分隔线隔开，每个副图 MUST 具备独立纵轴刻度。

#### Scenario: 无副图时布局不变

- **WHEN** 副图为空
- **THEN** 主图、成交量、日期轴的高度与改造前完全一致

#### Scenario: 一个副图

- **WHEN** 副图为 `['macd']`
- **THEN** 扣除日期轴后的剩余高度按 6 : 1.2 : 2.4 分配，主图约占 62.5%

#### Scenario: 两个副图

- **WHEN** 副图为 `['macd', 'kdj']`
- **THEN** 剩余高度按 6 : 1.2 : 2.4 : 2.4 分配，两个副图等高并各自绘制纵轴刻度

### Requirement: 主图叠加渲染

系统 SHALL 在主图绘制 MA 与 BOLL：BOLL 绘制上轨、中轨、下轨三条线，并在上轨与下轨之间绘制半透明填充带。

主图价格轴范围 MUST 同时包含可见蜡烛的最高/最低价与可见主图叠加指标值，线 MUST NOT 因超出蜡烛价格区间被裁剪。

#### Scenario: BOLL 带宽填充

- **WHEN** 用户开启 BOLL
- **THEN** 主图出现三条轨道线，上下轨之间为半透明填充带，中轨颜色与上下轨可区分

#### Scenario: 指标值撑开价格轴

- **WHEN** 可见区域内 BOLL 上轨高于所有蜡烛最高价
- **THEN** 价格轴上限抬高至包含上轨，上轨线完整可见

#### Scenario: 缺失值断笔

- **WHEN** 某些 K 线的 BOLL 值为 `null`（预热期）
- **THEN** 对应区段不连线，不出现连到 0 的折线

### Requirement: 副图渲染

系统 SHALL 在各副图窗格内按指标类型绘制：

- MACD：以 `0` 为基准的纵轴，`HIST` 柱按正负分色（正红负绿），`DIF` 与 `DEA` 两条线。
- KDJ：纵轴固定 `0~100`，绘制 `20/50/80` 三条虚线参考线，`K`、`D`、`J` 三条线。
- RSI：纵轴固定 `0~100`，绘制 `20/50/80` 三条虚线参考线，每个周期一条线。

所有线条 MUST 在值为 `null` 处断笔；可见窗口内无任何有效值时该窗格 MUST 显示占位提示，MUST NOT 绘制空白无标识的窗格。

#### Scenario: MACD 柱正负分色

- **WHEN** 一根 K 线的 `HIST` 为正、下一根为负
- **THEN** 前一根柱以红色绘制在 0 轴上方，后一根以绿色绘制在 0 轴下方

#### Scenario: KDJ 固定纵轴

- **WHEN** 可见 K 线的 KDJ 值全部在 40~60 之间
- **THEN** 纵轴仍为 0~100，参考线位于 20/50/80，不因数据范围自适应缩放

#### Scenario: 无有效值的窗格

- **WHEN** 副图指标在可见窗口内全部为 `null`
- **THEN** 该窗格显示占位提示（如「—」），不显示空白窗格

### Requirement: 指标图例与设置入口

系统 SHALL 在图表左上角按区域显示图例：主图图例（MA 各线 + BOLL）与每个副图窗格各自的图例。

图例 MUST 显示对应指标在当前参考 K 线上的值：存在悬停 K 线时取该 K 线，无悬停时取可见窗口最后一根；值缺失时显示 `—`。

点击主图图例项 MUST 切换该指标显示/隐藏并持久化；点击副图图例项 MUST 把对应副图移出窗格；点击设置入口 MUST 打开指标设置弹窗。

#### Scenario: 图例值随悬停更新

- **WHEN** 用户悬停到历史某根 K 线
- **THEN** 主图与各副图图例中的数值更新为该 K 线对应的指标值，移出 Canvas 后恢复为可见窗口最后一根的值

#### Scenario: 切换主图指标可见性

- **WHEN** 用户点击图例中的 MA10
- **THEN** 主图隐藏 MA10 并持久化该项可见性，重新打开 K 线图后 MA10 仍为隐藏

#### Scenario: 移出副图

- **WHEN** 用户点击 MACD 副图图例中的 MACD 项
- **THEN** MACD 窗格被移除，剩余副图重新分配高度，主图与成交量随之上移

### Requirement: 指标数值精度

主图叠加指标值（MA、BOLL）SHALL 使用与所在证券一致的价格精度：股票 2 位小数、基金 3 位小数。

副图指标值（MACD、KDJ、RSI）SHALL 固定使用 2 位小数。

#### Scenario: 股票与基金的精度差异

- **WHEN** 分别查看某股票（如 `600519`）与某基金（如 `510050`）的 BOLL 中轨值
- **THEN** 股票显示 2 位小数，基金显示 3 位小数

#### Scenario: 副图固定两位

- **WHEN** 查看 MACD 的 DIF 值 `0.12345`
- **THEN** 图例显示 `0.12`

### Requirement: 指标计算为纯函数且按需重算

指标计算 MUST 实现为纯函数（无 IO、无模块级可变状态），输入为 K 线序列与指标参数，输出为与 K 线等长的序列。

系统 MUST 仅在 K 线数据变化、周期/复权切换或指标参数变化时重算受影响的指标序列，MUST NOT 在绘制/交互（缩放、平移、悬停）时逐帧重算。

#### Scenario: 缩放平移不重算

- **WHEN** 用户对图表连续滚轮缩放与拖动平移
- **THEN** 不触发指标计算，仅按新可见窗口切片已有序列重绘

#### Scenario: 参数变化只重算受影响指标

- **WHEN** 用户只修改 MACD 参数
- **THEN** 仅 MACD 相关序列重算，MA/BOLL/KDJ/RSI 序列保持不变

