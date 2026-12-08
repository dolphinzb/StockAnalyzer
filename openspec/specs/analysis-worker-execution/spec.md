# analysis-worker-execution Specification

## Purpose
TBD - created by archiving change move-similarity-analysis-to-worker. Update Purpose after archive.
## Requirements
### Requirement: 检索在主进程之外的执行体运行

形态相似性检索的扫描与统计 MUST 在主进程之外的独立执行体（worker 线程）中完成。主进程 SHALL 只负责接收请求、转发进度、转发取消与返回结果，MUST NOT 在自身事件循环中执行逐股扫描、窗口打分或全量聚合。

检索进行期间，主进程 MUST 保持对窗口系统事件、菜单与其它 IPC 通道的响应能力。

#### Scenario: 检索期间主进程保持响应
- **WHEN** 全市场检索正在进行（预计数分钟）
- **THEN** 拖动窗口、切换菜单、打开其它页面的请求在 100 ms 内得到响应
- **AND** 界面不出现"未响应"状态

#### Scenario: 主进程不承担命中集合的内存
- **WHEN** 检索产生 1.2 万条命中
- **THEN** 主进程 RSS 不因扫描过程出现数百 MB 级增长，扫描期内存峰值由执行体承担

### Requirement: 进度事件覆盖全部阶段并由主进程即时转发

执行体 SHALL 按固定节流（每 N 只标的或每 400 ms，取先到者）推送 `scan` 阶段进度，并在汇总阶段推送 `aggregate` 阶段进度。主进程 SHALL 在收到事件后立即转发给渲染进程，MUST NOT 累积到检索结束后批量发送。

进度百分比 MUST 单调不减，且 MUST 在取消后停止发送。

#### Scenario: 长任务期间进度持续滚动
- **WHEN** 全市场检索已处理 1000 / 5563 只标的
- **THEN** 页面显示的百分比与"已扫描 X / Y 只"随执行体推进持续更新，不停在 0%

#### Scenario: 取消后进度停止
- **WHEN** 用户在执行体扫描途中取消
- **THEN** 取消生效后页面不再收到新的进度事件

### Requirement: 取消通过共享内存标志位即时生效并返回部分结果

取消请求 SHALL 通过 `SharedArrayBuffer` 中的标志位传达给执行体，MUST NOT 依赖主进程事件循环处理消息。执行体 SHALL 在每只标的开始前检查该标志，命中后停止扫描并把已完成部分汇总返回。

从写入标志位到执行体停止的延迟 SHALL 不超过 200 ms（不含当前这一只标的已开始的同步读库与打分）。取消后的结果 MUST 标记为不完整（`truncated = true`）并附带"检索已取消"告警。

主进程 SHALL 在写入标志位后等待执行体自行结束；超过 5 s 仍未结束的，MUST 强制终止执行体，并向调用方返回可读错误或已缓存的部分结果，MUST NOT 让渲染进程无限等待。

#### Scenario: 取消后快速返回部分结果
- **WHEN** 扫描到 3000 / 5563 只时用户点击取消
- **THEN** 200 ms 内执行体停止，返回已扫 3000 只对应的命中与统计
- **AND** 结果标记 `truncated = true`，页面顶部显示"结果不完整"

#### Scenario: 执行体停止后再次检索可正常开始
- **WHEN** 用户取消上一次检索后立即发起新检索
- **THEN** 新检索正常启动，旧执行体已被终止，不出现两个检索并行

### Requirement: 执行体异常与资源上限被隔离

执行体 MUST 设置堆内存上限（`resourceLimits.maxOldGenerationSizeMb`）。执行体因内存超限、未捕获异常或崩溃退出时，主进程 MUST 把本次请求转成可读错误返回，并保持应用可用；MUST NOT 造成主进程崩溃或渲染进程永久等待。

错误信息 MUST 包含失败原因类别（超限 / 异常退出 / 启动失败），便于用户判断是否缩小检索范围后重试。

#### Scenario: 执行体崩溃不影响应用
- **WHEN** 执行体因内存超限被终止
- **THEN** 页面收到"检索进程内存超限，请提高门槛或缩小范围"一类可读错误
- **AND** 应用仍可正常操作，再次点击检索可以重新开始

### Requirement: 迁移前后统计结果一致

在相同数据库、相同请求参数下，迁移到执行体后的命中集合与统计输出 MUST 与主进程版本逐字段一致：`totalHits`、各周期 `sampleSize` / `winRate` / `median` / 分位数 / MFE / MAE、基线样本与对照、行业分组对照、条件分层桶。

执行的物理位置变化 MUST NOT 改变检索范围、相似度口径、统计口径或页面字段。

#### Scenario: 同参数两版结果一致
- **WHEN** 用同一行情库分别以主进程版与执行体版执行 `windowLength=20`、`minShapeSimilarity=0.9`、全市场、不截断
- **THEN** 两次的 `totalHits`、各周期统计与基线样本数完全相同

#### Scenario: 页面契约不变
- **WHEN** 迁移完成后打开形态相似页
- **THEN** 参数区、命中列表、周期统计、行业对照、条件分层的字段与分页行为与迁移前一致

### Requirement: 执行体生命周期受控且只读访问行情库

每次检索 SHALL 使用独立的执行体实例，检索结束或取消后 MUST 终止并释放其内存，MUST NOT 常驻后台。同一时刻 SHALL 只允许一个检索运行；新请求到达时 MUST 先终止旧执行体。

执行体 MUST 以只读方式打开行情库（`readonly: true`、`fileMustExist: true`），MUST NOT 创建表、执行迁移或写入任何数据。WAL 模式下 MUST 与主进程的读写连接共存，主进程正在写入时读取 MUST 返回已提交快照而非报错。

#### Scenario: 检索结束后内存释放
- **WHEN** 检索完成并返回结果
- **THEN** 执行体被终止，其堆内存被释放，连续两次检索不出现内存累加

#### Scenario: 只读连接不干扰主进程写入
- **WHEN** 执行体正在读取日线，主进程同时在写入新的同步批次
- **THEN** 执行体读取不报错，且不会写入或修改行情库

