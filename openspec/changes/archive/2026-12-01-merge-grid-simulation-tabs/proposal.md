## Why

左侧导航中的「网格」与「网格仿真」（规格中称「网格交易仿真」）是两个独立页面，但二者围绕同一套网格策略：用户需要在两个菜单间来回切换才能对照仿真结果与交易/开仓计算。独立页面还造成导航项冗余、样式重复和共享逻辑分散。把仿真并入网格页面后，用户可在同一上下文中依次查看仿真、交易计算与开仓计算。

## What Changes

- 移除左侧导航中的「网格仿真」独立入口，保留「网格」入口作为合并后页面的唯一入口。
- 合并后的网格页面固定包含三个 tab，顺序为：网格仿真（第一）、交易计算（第二）、开仓计算（第三）；默认激活第一个 tab。
- 原 `GridSimulationView` 的内容迁入网格页面第一个 tab，原 `GridView` 的交易计算与开仓计算迁入第二、第三个 tab。
- 三个 tab 在页面生命周期内各自保留表单输入与计算结果；切换 tab 不丢失未提交的数据。
- **BREAKING**：`viewComponents` / `ViewId` 中的 `grid-simulation` 独立视图标识被移除，不再可通过导航直接打开独立仿真页；仿真能力通过网格页面的第一个 tab 提供。
- 为三个 tab 拆分独立子组件，隔离两个原页面同名的样式类（如 `.metric-card`、`.result-card`，列数分别为 3/5），避免合并后样式互相覆盖。

## Capabilities

### New Capabilities

- `grid-unified-workspace`: 合并后的网格工作台，规定三个 tab 的组成、顺序、默认激活项、状态保持以及导航入口。

### Modified Capabilities

- `grid-trading-simulation`: 仿真能力从独立导航页面改为统一工作台的第一个 tab，相关使用场景与导航要求随之调整。
- `ui-style-system`: 页面一级标题与导航规范不再将「网格交易」「网格模拟」列为独立页面，改为统一页面下的 tab 标题。
- `index-status-bar`: 视图集合移除 `grid-simulation`，切换视图后状态栏可见性的场景同步更新。

## Impact

- 代码：`src/components/SideNav.vue`（导航项）、`src/composables/useNavigation.ts`（`ViewId`）、`src/App.vue`（视图注册与渲染）、`src/views/GridView.vue` 与 `src/views/GridSimulationView.vue`（拆分/迁移为 tab 子组件）。
- 规格：新增 `grid-unified-workspace` 规格；修改 `grid-trading-simulation`、`ui-style-system`、`index-status-bar` 规格。
- 后端与 API：无变更。`grid:calculatePosition` / `grid:calculateOpen` IPC 与纯前端仿真计算（`useGridSimulation`）保持原样。
