## Context

`market:securities:refresh` 是单次 await 的直连更新，名录抓取后逐只下载缺失行业，耗时可能数分钟。页面目前只用按钮 loading 表示「更新中…」，用户无法判断是否卡住。股票列表页通过 `App.vue` 的 `<component :is>` 渲染，切换页面会卸载组件；`Modal.vue` 使用 Teleport 到 body 的全屏遮罩，默认遮罩点击可关闭且始终显示关闭按钮。

## Goals / Non-Goals

**Goals:**
- 用户能看到阶段、行业处理计数与进度条，以及最终更新结果。
- 更新过程中弹出层不可关闭，完成后不自动关闭、由用户确认关闭。
- 用户可随时通过侧边栏切换到其它页面，更新继续进行。
- 不引入任务状态表、断点、取消或轮询接口。

**Non-Goals:**
- 不改变直连更新的写入语义与并发保护。
- 不提供取消更新能力。
- 不在其它页面展示进度弹出层。
- 不持久化进度到磁盘；仅内存态，应用重启后丢弃。

## Decisions

### D1：用事件推送进度，不用轮询
主进程在 IPC 处理器内通过 `event.sender.send('market:securities:refresh:progress', payload)` 发送只读进度；preload 暴露 `onRefreshProgress(callback)` 返回取消订阅函数。事件负载包含 `stage`（`universe` / `industry` / `done`）、`processed`、`total`、`success`、`error`，done 时带最终 `total` / `active` / `industryUpdated`。

**备选方案**：轮询 `getStatus()` 或查状态表。弃用：与本次「无状态管理」目标冲突。

### D2：进度状态放在模块级 store，不放在页面组件
`App.vue` 切换页面不保留组件实例，因此用 `src/stores/securitiesRefresh.ts` 的模块级 ref 保存当前阶段、计数、开始时间与结果，并只在首次订阅进度事件。页面卸载时 store 保留状态；返回股票列表页时若 `running` 或结果未确认，自动恢复弹出层。

**备选方案**：用 Pinia store。弃用：当前只需要单例横切状态，模块级 ref 足够，避免新增完整 store 模板。

### D3：弹出层属于股票列表页，但不锁住导航
进度弹出层由 `SecuritiesDirectoryView.vue` 渲染，条件为 store 中存在活动会话且未被用户确认关闭。修改 `Modal.vue` 增加 `closable` 与 `closeOnOverlayClick` 能力：运行中 `closable=false` 且遮罩不关闭；同时遮罩层 `pointer-events: none`、弹窗容器 `pointer-events: auto`，使侧边栏始终可点击。完成后弹出层切换为结果态并显示「关闭」按钮。

**备选方案**：把弹窗放到 `App.vue` 全局渲染。弃用：违反「弹出层针对股票列表页」的范围要求。

### D4：完成后不自动关闭，用户显式确认
进度事件 `done` 后 store 标记 `running=false` 并保留结果；弹窗展示名录数、行业更新数、错误信息和「关闭」按钮。用户点击关闭后 store 标记 `acknowledged=true`，弹窗消失且之后不再自动弹出，直到下次点击更新。

### D5：按钮与弹窗的职责
运行中页头按钮禁用并显示「更新中…」（不提供重新打开入口，因为弹窗不关闭；若用户切走再回来，弹窗按 store 状态自动恢复）。完成后按钮恢复为「更新股票列表」。

## Risks / Trade-offs

- [遮罩 pointer-events: none 会让弹窗外点击穿透到页面内容] → 仅允许侧边栏导航；内容区点击穿透可接受，因为运行中操作以弹窗为准，无其它写操作。
- [页面切换后弹窗消失，用户可能以为更新中断] → 返回股票列表页时按 store 自动恢复；其它页面不展示，符合范围要求。
- [事件丢失导致状态停在 running] → 以 IPC Promise 的 resolve/reject 作为最终兜底：无论是否收到 done 事件，点击流程结束时都写入最终结果状态。

## Migration Plan

无数据库结构变更。实现顺序：事件契约与主进程发送 → preload/store → 弹窗组件与页面接入 → 测试。回滚只需回退代码，直连更新能力保持不变。

## Open Questions

无。范围已确认：弹出层属于股票列表页、运行中不可关闭、完成后不自动关闭且允许切换页面。
