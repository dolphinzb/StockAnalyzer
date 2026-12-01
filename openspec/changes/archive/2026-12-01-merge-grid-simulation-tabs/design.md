## Context

当前导航采用「模块级 `ref` + 动态组件」模式，没有 URL 路由：`SideNav.vue` 配置 `grid` 与 `grid-simulation` 两个菜单项，`App.vue` 通过 `viewComponents` 映射到 `GridView` 与 `GridSimulationView` 两个单体 SFC。`GridView` 已有页面内联的两 tab（交易计算 / 开仓计算），`GridSimulationView` 是纯前端仿真页。主规格 `grid-trading-simulation` FR-001 明确要求独立导航入口。

约束：项目没有通用 Tab 组件；`ui-style-system` 要求设计令牌与基础控件样式单一来源；`FundManagementView` 提供了「tab 导航 + 各 tab 拆子组件」的既有范例。两个原页面定义了同名样式类（`.metric-card`、`.result-card` 等）但列数不同，直接拼接会互相覆盖。

## Goals / Non-Goals

**Goals:**

- 移除独立仿真入口，只保留「网格」入口，进入后固定呈现三个 tab：网格仿真、交易计算、开仓计算。
- 完整保留原有仿真、交易计算、开仓计算的行为与结果展示，不改动算法与 IPC。
- 切换 tab 时保留各 tab 在页面生命周期内的表单输入与计算结果。
- 同步修订受影响的 OpenSpec 规格，使规格与新的导航结构一致。

**Non-Goals:**

- 不引入 vue-router、URL 深链或旧视图 ID 兼容层。
- 不新建全项目通用 Tab 组件，也不重构其他页面的 tab 实现。
- 不改变仿真算法、手续费/印花税模型、网格策略选项或后端 IPC 协议。
- 不将 tab 选择持久化到磁盘，重启应用后回到默认第一个 tab。

## Decisions

**D1：入口收敛方式。** 从 `SideNav.navItems` 删除 `grid-simulation`，从 `useNavigation.ts` 的 `ViewId` 移除 `'grid-simulation'`，从 `App.vue` 移除 `GridSimulationView` 的 import 与映射。保留 `grid` 入口作为唯一入口。理由：无 URL 路由，不存在外部深链需要兼容；保留隐藏视图只会增加维护面。备选（保留旧 ID 做重定向）被否决。

**D2：tab 结构与状态保持。** 合并后的 `GridView` 使用 `activeTab = ref<'simulation' | 'trade' | 'open'>('simulation')`，三个 tab 按钮顺序固定。各 tab 内容由 `<KeepAlive>` 包裹的子组件承载，通过动态组件切换，从而保留表单与结果状态；不使用 `v-show` 堆叠全部内容，避免三份 DOM 同时存在。理由：既有两 tab 逻辑可直接平移，`KeepAlive` 以最小改动满足状态保持要求。备选（把全部逻辑内联进一个 SFC）会因同名 CSS 类产生样式冲突。

**D3：组件拆分边界。** 在 `src/views/grid/` 下新增 `GridSimulationTab.vue`、`GridTradeTab.vue`、`GridOpenTab.vue`，分别迁移原 `GridSimulationView`、原 `GridView` 的交易计算段与开仓计算段的模板、脚本和样式；`GridView.vue` 退化为「页面标题 + tab 导航 + 内容区」的壳。各子组件样式使用 `scoped`，消除原两页同名类的列数冲突。理由：与 `FundManagementView` 的子组件拆分惯例一致。

**D4：命名与文案。** tab 标题使用「网格仿真」「交易计算」「开仓计算」。侧栏菜单删除仿真项后不再出现「网格仿真」菜单文案；规格中的「网格交易仿真」指能力而非独立页面。理由：保持用户可发现性，避免同时维护两套名称。备选（改成「网格交易仿真」长标题）会增加 tab 宽度，未采用。

**D5：规格同步策略。** `grid-trading-simulation` 的 FR-001 用 MODIFIED 整块替换；`ui-style-system` 的「页面一级标题统一」场景与 `index-status-bar` 的「切换视图后状态栏仍可见」场景用 MODIFIED 更新；新增 `grid-unified-workspace` 规格描述统一入口与 tab 行为。理由：避免把导航要求误放到实现细节里。

## Risks / Trade-offs

- [风险] 两个原页面存在同名 CSS 类但列数不同（3 列 / 5 列），合并后可能样式互相覆盖 → 按 D3 拆成 `scoped` 子组件，并逐 tab 验证指标卡片布局。
- [风险] `KeepAlive` 保活可能导致仿真页的监听或定时器残留 → 仿真为同步纯计算，迁移时核查 `onMounted`/`onUnmounted`，不把全局监听放进 tab 子组件。
- [风险] 用户习惯了旧「网格仿真」菜单，入口消失后短期找不到入口 → 仿真放在第一个 tab 并在 tab 标题中保留「网格仿真」字样，提升可发现性。
- [取舍] 不做旧视图 ID 兼容与 tab 选择持久化，换取更简单的状态模型；如后续需要恢复上次 tab，再以新变更扩展。

## Migration Plan

1. 先按 D3 拆分三个 tab 子组件并迁移逻辑/样式，保持各自可独立运行。
2. 再按 D1/D2 改造 `GridView`、导航与视图注册。
3. 按 D5 更新规格制品。
4. 回归验证：三个 tab 的计算/仿真结果与合并前一致；切换 tab 后表单与结果保留；侧栏只剩一个网格入口；状态栏跨 tab 常驻。
5. 回滚：按提交回退即可，无数据迁移或数据库变更。

## Open Questions

- 是否需要在窗口重启后恢复上次激活的 tab？当前设计不做，需用户确认后再作为新范围处理。
- 是否需要把 tab 标题「网格仿真」统一改成规格用语「网格交易仿真」？当前采用短标题，待用户反馈。
