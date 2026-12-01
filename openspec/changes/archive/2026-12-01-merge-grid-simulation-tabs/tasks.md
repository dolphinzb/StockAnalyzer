## 1. 拆分 tab 子组件

- [x] 1.1 新建 `src/views/grid/GridSimulationTab.vue`，从 `GridSimulationView.vue` 迁移仿真参数表单、策略选择、结果区与操作历史的模板/脚本/样式，保留 `useGridSimulation`、`klineAPI.getChartData`、`useToast` 与 `AppIcon` 依赖，样式改为 `scoped`
- [x] 1.2 新建 `src/views/grid/GridTradeTab.vue`，从 `GridView.vue` 迁移「交易计算」段（持仓计算表单、结果区、策略说明、`calculatePosition` 调用与持仓自动填充），样式改为 `scoped`
- [x] 1.3 新建 `src/views/grid/GridOpenTab.vue`，从 `GridView.vue` 迁移「开仓计算」段（表单、结果区与 `calculateOpen` 调用），样式改为 `scoped`
- [x] 1.4 核查三个子组件无残留的全局监听或定时器，并确认原两页同名样式类（`.metric-card`、`.result-card` 等）已作用域隔离、列数（3/5）互不影响

## 2. 改造网格页面与导航

- [x] 2.1 将 `GridView.vue` 改造为壳页面：保留页面一级标题，按「网格仿真 / 交易计算 / 开仓计算」顺序渲染 tab 按钮，`activeTab` 默认为 `'simulation'`，用 `KeepAlive` + 动态组件承载三个子组件
- [x] 2.2 从 `src/components/SideNav.vue` 的 `navItems` 删除 `grid-simulation` 菜单项，侧栏只保留 `grid` 入口
- [x] 2.3 从 `src/composables/useNavigation.ts` 的 `ViewId` 联合类型移除 `'grid-simulation'`
- [x] 2.4 从 `src/App.vue` 移除 `GridSimulationView` 的 import 和 `viewComponents` 映射项
- [x] 2.5 确认无引用后删除 `src/views/GridSimulationView.vue`，避免遗留重复页面

## 3. 回归验证

- [x] 3.1 验证点击左侧「网格」入口进入默认「网格仿真」tab，三个 tab 的顺序与标题符合规格
- [x] 3.2 验证四种网格策略的仿真结果、交易计算与开仓计算结果与合并前一致，非法参数提示与重置行为不变
- [x] 3.3 验证在 tab 间来回切换后表单输入与结果不丢失，侧栏无独立仿真入口，指数状态栏在 tab 切换时保持常驻
- [x] 3.4 运行项目既有的类型检查/构建命令，确认无编译错误

## 4. 规格校验

- [x] 4.1 运行 `openspec validate merge-grid-simulation-tabs`，确认新增与修改的 delta 规格通过校验
- [x] 4.2 对照 `specs/grid-unified-workspace/spec.md` 逐条确认实现满足统一入口、tab 顺序与状态保持要求
