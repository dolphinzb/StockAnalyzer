## Context

形态相似页（`/pattern-similarity`）是固定高度的纵向 flex 容器，整体 `overflow-y: auto`。结果区自上而下依次为：当前形态（K 线图）、周期统计（表）、相似历史片段后续行情分布（扇形图）、命中片段（可分页长表）、片段预览（K 线图）、同行业 vs 非同行业（表）、条件分层（四个维度各自的 `<details>`）、参数与口径（说明文字）。多个图表与长表叠加后滚动成本高，用户难以快速聚焦胜率与绝对收益分布。

现有实现约束：

- `KlineChartPanel.vue` 仅通过 `defineExpose` 暴露 `scrollToIndex`；底层 `useKlineChart` 暴露了 `drawChart`，但没有 `ResizeObserver`，折叠期间 canvas 尺寸为 0，展开后不会自动重绘。
- `useKlineChart.scrollToIndex` 在目标索引已可见时直接返回，不能依赖它顺带触发重绘。
- 页面已有原生 `<details>/<summary>` 用例（条件分层内各维度），样式与交互约定可复用。

## Goals / Non-Goals

**Goals:**

- 上述 8 个区块的标题行均可点击折叠/展开，折叠时保留副标题摘要。
- 主指标区块（当前形态、周期统计、行情分布）默认展开；明细与次要区块（命中片段、片段预览、行业对照、条件分层、参数与口径）默认折叠。
- 折叠状态不持久化；每次检索成功后恢复默认。
- 命中行选中时自动展开片段预览；图表区块展开后正确重绘并保持高亮位置。
- 保留键盘操作与无障碍语义。

**Non-Goals:**

- 不改变检索参数、统计口径、命中集合、排序或任何 API / 数据结构。
- 不新增折叠动画或过渡效果，不引入 UI 组件库。
- 不把展开状态写入 localStorage、URL 或后端。
- 不修改其他页面的折叠组件，不重构 `useKlineChart` 的绘制体系。

## Decisions

**D1：用原生 `<details>/<summary>` 实现区块折叠。**

每个结果区块由 `<section class="panel">` 改为受控 `<details class="panel" :open="..." @toggle="...">`，原 `<div class="section-header">` 改为 `<summary class="section-header">`，标题 `<h2>` 与副标题 `<span>` 保留在 `summary` 内。

理由：原生元素自带键盘操作（Enter/Space）与 `open` 语义，无需手写 `role`/`tabindex`/`aria-expanded`，且本页已有 `<details>` 先例。替代方案是自定义 header + `v-if` + 手写 ARIA，代码更多且容易遗漏无障碍属性。

**D2：折叠状态用组件内 reactive 记录，不持久化。**

在 `PatternSimilarityView.vue` 内维护 `sectionOpen: Record<SectionKey, boolean>`，初值按 D3 设定。`@toggle` 处理器从 `event.target.open` 回写状态，保证浏览器原生行为与 Vue 状态一致；`handleRun` 在 `await store.run(...)` 成功后调用 `resetSections()` 恢复默认。跨页面随组件销毁自然重置。

理由：符合「展开状态不需要跨页面/跨检索保留」的确认结论，且不引入存储键与迁移成本。替代方案（localStorage 持久化）被明确排除。

**D3：默认展开/折叠按信息层级划分。**

当前形态、周期统计、相似历史片段后续行情分布默认展开；命中片段、片段预览、同行业 vs 非同行业、条件分层、参数与口径默认折叠。理由：用户核心诉求是绝对方向（胜率、胜率差、收益分布），主指标必须在首屏可见；命中明细、单片段预览、行业对照与口径是下钻/次要参考，收起后不抢视线。注意「条件分层」区块整体默认折叠，但展开后其内部四个维度仍遵循现有 spec「总体默认展开、其余折叠」的规则，两者是不同层级，不冲突。

**D4：图表展开时显式调用 `drawChart`。**

在 `KlineChartPanel.vue` 的 `defineExpose` 增加 `drawChart: () => chart.drawChart()`（底层 `useKlineChart` 已暴露，无需改 composable）。视图的 `onSectionToggle` 在检测到区块从折叠变为展开后，`await nextTick()` 再调用对应 panel ref 的 `drawChart()`。

理由：canvas 在隐藏期间尺寸为 0，展开后必须重设像素尺寸并重绘；`scrollToIndex` 有「已可见则不调整」短路，不能作为重绘触发点。替代方案是给 `useKlineChart` 加 `ResizeObserver`（通用但触及共享 composable，回归面大）或用 `v-if` 销毁重建（会丢失当前缩放与定位）。

**D5：命中行选中时自动展开片段预览，但自动加载不展开。**

`loadPreview(hit)` 负责加载数据与定位，不再修改折叠状态；新增 `onHitClick(hit)` 处理器，先将 `sectionOpen.preview = true` 再调用 `loadPreview(hit)`，命中行模板改用该处理器。这样用户从列表点击命中时仍能看到预览与高亮，而 `watch(store.result)` 中检索完成后的首条命中自动加载不会把预览区块意外展开，保持默认折叠态。这条区分在预览默认折叠后是必需的——若沿用原实现，检索完成即展开预览，默认值会被立即覆盖。

**D6：样式处理。**

`.section-header` 去掉 `summary` 默认 marker（`list-style: none` 与 `::-webkit-details-marker { display: none }`），加 `cursor: pointer; user-select: none`，并用 CSS 三角在 `[open]` 时旋转表示状态。折叠态用 `.panel:not([open]) > .section-header { margin-bottom: 0 }` 消除多余空白。

## Risks / Trade-offs

- **[Risk] `@toggle` 在初始渲染时可能触发一次** → Mitigation：处理器写成幂等，只同步 `event.target.open`，仅在状态确实变为展开时调用重绘。
- **[Risk] 受控 `:open` 与浏览器原生 toggle 行为打架** → Mitigation：不在处理器里强制设置 DOM 的 `open`，而是以 `event.target.open` 为事实来源回写组件状态；Vue 随后用同一值重新渲染，不会产生冲突。
- **[Risk] 折叠期间 canvas 尺寸为 0，展开后短暂空白** → Mitigation：`nextTick` 后显式 `drawChart`，与 D4 一致。
- **[Risk] 折叠后副标题摘要被用户忽略** → Mitigation：标题行整体保留在 `summary` 内，命中数、基线样本数等关键数字在折叠态仍可见。
- **[Risk] 现有 spec 多处「页面 SHALL 展示……」被解读为必须始终可见** → Mitigation：delta spec 明确折叠态为「可展开查看」，不改变数据内容与统计口径；归档时该约束写入主 spec。
- **[Trade-off] 不持久化意味着用户每次检索都要重新折叠次要区块** → 这是用户确认的取舍，换来的是首屏结论稳定可见与更少的状态管理代码。

## Migration Plan

无数据迁移与后端变更。上线后行为即时生效；如需回滚，仅回退 `PatternSimilarityView.vue`、`KlineChartPanel.vue` 两个文件与 scoped SCSS，spec 主文件由 OpenSpec archive 的逆操作或重新归档处理。

## Open Questions

无。设计决策已在讨论阶段由用户确认：全部可折叠、主指标默认展开、状态不持久化、条件分层与参数口径纳入折叠。
