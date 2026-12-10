## Why

「更新股票列表」可能持续数分钟，目前只有按钮 loading，用户无法知道进行到哪一步、是否卡死。需要在股票列表页提供可读的阶段、计数与进度条；同时用户仍可切换到自选股等其它页面，不能被更新流程锁住。

## What Changes

- 新增只读进度事件 `market:securities:refresh:progress`：主进程在直连更新过程中推送阶段（抓取名录 / 下载行业 / 完成）、行业已处理数与总数、最终结果与错误。事件不写任何状态表、不提供取消或轮询接口。
- 股票列表页点击「更新股票列表」后显示进度弹出层：运行中不可关闭、显示阶段文案与行业进度条/计数；完成后不自动关闭，切换为结果态并显示「关闭」按钮。
- 弹出层只属于股票列表页：遮罩不拦截侧边栏点击，用户可切换到其它页面；进度状态由全局 store 保留，返回股票列表页时若仍在更新或结果尚未确认则恢复显示弹出层。
- `Modal.vue` 增加可配置关闭能力：可隐藏关闭按钮并禁止遮罩点击关闭，默认行为不变。

## Capabilities

### New Capabilities
- `securities-refresh-progress`: 直连更新名录与行业的只读进度事件契约，以及股票列表页进度弹出层的展示、跨页面导航与结果确认行为。

### Modified Capabilities
- `securities-universe-direct-refresh`: 直连更新通道在执行期间推送只读进度事件，不改变其无状态、无任务调度的本质。
- `securities-directory-ui`: 更新按钮点击后改为弹出层反馈，明确运行中与完成后的关闭规则及页面切换边界。

## Impact

- `shared/types/index.ts`：新增进度事件负载与 `MarketDataAPI.onRefreshProgress`。
- `electron/index.ts`、`preload/index.ts`：主进程发送进度事件，preload 暴露订阅与取消订阅。
- `src/components/Modal.vue`、`src/stores/securitiesRefresh.ts`（新建）、`src/views/SecuritiesDirectoryView.vue`：全局进度状态、不可关闭弹出层与结果态。
- 测试：进度事件、弹窗交互、页面切换恢复行为相关单元测试补充。
