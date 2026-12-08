## 1. 折叠状态与结构改造

- [x] 1.1 在 `PatternSimilarityView.vue` 引入 `reactive`，定义 `SectionKey` 与 `sectionOpen` 状态，按默认展开/折叠设定初值，并实现 `resetSections()`
- [x] 1.2 将 8 个结果区块的 `<section class="panel ...">` 改为受控 `<details class="panel ..." :open="..." @toggle="...">`，并把各自 `<div class="section-header">` 改为 `<summary class="section-header">`（条件分层与参数口径纳入）
- [x] 1.3 实现 `onSectionToggle`：以 `event.target.open` 回写 `sectionOpen`，处理器幂等

## 2. 联动与图表重绘

- [x] 2.1 在 `KlineChartPanel.vue` 的 `defineExpose` 增加 `drawChart`，并更新视图中 `currentPanel` / `previewPanel` 的 ref 类型
- [x] 2.2 在 `onSectionToggle` 中，区块由折叠变为展开时 `await nextTick()` 后调用对应图表 ref 的 `drawChart()`
- [x] 2.3 新增 `onHitClick` 处理器：设置 `sectionOpen.preview = true` 后调用 `loadPreview`，命中行模板改用它，使折叠态下点击命中行自动展开片段预览，而检索完成自动加载不展开
- [x] 2.4 在 `handleRun` 的 `await store.run(security.code)` 成功后调用 `resetSections()`

## 3. 样式与无障碍

- [x] 3.1 为 `.section-header` 去掉 `summary` 默认 marker，设置 `cursor: pointer` 与 `user-select: none`
- [x] 3.2 添加纯 CSS 折叠箭头，随 `[open]` 状态旋转
- [x] 3.3 折叠态下消除标题行多余底部间距（`.panel:not([open]) > .section-header { margin-bottom: 0 }`）

## 4. 验证与收尾

- [x] 4.1 运行 `openspec validate add-collapsible-sections`，确认 change 校验通过
- [x] 4.2 运行前端类型检查 / lint，确认无新增错误
- [x] 4.3 在页面上逐项验证：默认展开/折叠状态、折叠保留摘要、图表折叠再展开不空白且高亮位置正确、折叠态选中命中自动展开预览、重新检索后恢复默认

## 5. 默认态调整（命中片段与片段预览改为折叠）

- [x] 5.1 将 `DEFAULT_SECTION_OPEN` 中 `hits` 与 `preview` 改为 `false`，其余默认态不变
- [x] 5.2 将展开预览的逻辑从 `loadPreview` 移到 `onHitClick`，命中行 `@click` 改用新处理器，避免检索完成自动加载首条命中时展开预览
- [x] 5.3 同步更新 proposal / design / spec delta 中的默认态与联动描述，并补充「自动加载不展开预览」场景
- [x] 5.4 重新验证：静态检查通过，浏览器复核 8 区块默认态与点击命中行展开预览
