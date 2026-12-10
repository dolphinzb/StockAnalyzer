# 计划：股票列表更新进度弹出层

## 1. 背景与目标
- 关联 proposal：`add-securities-refresh-progress/proposal.md`
- 业务问题：直连更新可能耗时数分钟，按钮 loading 无法告知进度与是否卡住。
- 用户场景：点击更新后看到阶段与行业进度；更新中可切换到自选股等页面；完成后结果弹窗由用户手动关闭。
- 成功标准：进度可读、更新中不关闭、完成后不自动关闭、侧边栏可导航、返回股票列表页可恢复、无状态表/轮询。
- 不在范围内：取消更新、其它页面展示、进度持久化。

## 2. 现状与约束
- `market:securities:refresh` 单次 await 完成名录与行业；`App.vue` 用 `<component :is>` 切换页面会卸载组件；`Modal.vue` Teleport 到 body 且默认可关闭。
- 已有进度事件模式：`analysisAPI.onProgress` 通过 `ipcRenderer.on` 订阅，`electron/index.ts` 用 `event.sender.send` 发送。
- 约束：不写 `sync_state` / `security_industry_sync_state`，不新增轮询接口，不改变直连写入语义。

## 3. 总体架构
- 架构风格：主进程事件推送 + 渲染进程模块级状态 + 页面级弹出层。
- 模块：进度事件契约、主进程发送、preload 订阅、全局进度 store、Modal 能力扩展、股票列表页接入。
- 关键调用链：点击按钮 → IPC 直连更新 → 进度事件 → store → 弹出层；Promise 结果兜底写入终态。

## 4. 模块设计
### 4.1 进度事件契约
- 负载：`{ stage: 'universe'|'industry'|'done', processed?, total?, success?, error?, total?, active?, industryUpdated? }`。
- 通道：`market:securities:refresh:progress`，只读推送。

### 4.2 主进程发送
- 在 `market:securities:refresh` 处理器中：调用名录抓取前发 `universe`；行业补齐前取目标数，处理中发 `industry`；结束时发 `done`。
- `refreshIndustriesDirect` 增加可选 `onProgress(processed,total)` 回调，不改变既有返回值。

### 4.3 渲染进程 store
- 模块级 ref 保存 `stage / processed / total / startedAt / result / running / acknowledged`。
- 首次点击时订阅事件；Promise 结果兜底写入终态；提供 `reset()` 与取消订阅。

### 4.4 弹出层
- 复用 `Modal.vue`，新增 `closable` 与允许侧边栏交互的遮罩配置；运行中隐藏关闭按钮、禁止遮罩关闭，完成后显示关闭按钮。

## 5. 数据设计
- 无数据库表变更；进度只在内存与 IPC 事件中流转。

## 6. 接口设计
### 6.1 内部接口
- `MarketDataAPI.onRefreshProgress(callback): () => void`。
- `refreshIndustriesDirect(db, deps, options)` 增加 `onProgress` 回调。

### 6.2 外部接口
- IPC 事件 `market:securities:refresh:progress`，无请求/响应语义，不参与入参校验。

## 7. 关键流程
1. 点击更新 → store 创建会话并订阅 → 弹出层显示。
2. 主进程发送 universe / industry 进度 → 弹出层更新文案与进度条。
3. 用户可切到其它页面；store 保留状态，页面卸载后弹出层消失。
4. 返回股票列表页时按 store 恢复弹出层。
5. 完成事件或 Promise 结果写入终态 → 弹出层转结果态且仍显示；用户关闭 → 标记已确认。

## 8. 非功能设计
- 可靠性：Promise 兜底防止事件丢失卡在 running。
- 可访问性：进度文本使用 `aria-live="polite"`。
- 兼容性：`Modal.vue` 新增属性默认保持原有行为。

## 9. 风险与取舍
- 遮罩允许侧边栏点击会穿透内容区 → 运行中没有其它写操作，可接受。
- 进度事件丢失 → Promise 兜底终态。
- 应用重启后进度丢失 → 不持久化，符合范围。

## 10. 与 OpenSpec 工件的对应关系
- proposal 的范围落到 4、6、7 节。
- `securities-refresh-progress` 场景由 4.3、4.4、7 实现；`securities-universe-direct-refresh` 场景由 4.1、4.2 实现；`securities-directory-ui` 场景由 4.4、7 实现。
- design 的 D1~D5 对应 3、4、6、9 节。
- tasks 各组任务对应上述模块与接口。
