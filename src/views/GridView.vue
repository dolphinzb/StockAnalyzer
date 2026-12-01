<script setup lang="ts">
import { computed, ref } from 'vue';
import GridSimulationTab from './grid/GridSimulationTab.vue';
import GridTradeTab from './grid/GridTradeTab.vue';
import GridOpenTab from './grid/GridOpenTab.vue';

defineOptions({
  name: 'GridView'
});

type GridTab = 'simulation' | 'trade' | 'open';

const activeTab = ref<GridTab>('simulation');

const tabComponents = {
  simulation: GridSimulationTab,
  trade: GridTradeTab,
  open: GridOpenTab
};

const activeComponent = computed(() => tabComponents[activeTab.value]);
</script>

<template>
  <div class="page grid-view">
    <div class="tabs">
      <button
        :class="['tab', { active: activeTab === 'simulation' }]"
        @click="activeTab = 'simulation'"
      >
        网格仿真
      </button>
      <button
        :class="['tab', { active: activeTab === 'trade' }]"
        @click="activeTab = 'trade'"
      >
        交易计算
      </button>
      <button
        :class="['tab', { active: activeTab === 'open' }]"
        @click="activeTab = 'open'"
      >
        开仓计算
      </button>
    </div>

    <div class="tab-content">
      <KeepAlive>
        <component :is="activeComponent" />
      </KeepAlive>
    </div>
  </div>
</template>

<style scoped lang="scss">
// 页面骨架、卡片、按钮、表单控件均由全局基础类提供，此处只保留 tab 导航布局
.grid-view {
  overflow: auto;
}

.tabs {
  display: flex;
  gap: 0;
  margin-bottom: var(--space-4);
  border-bottom: 2px solid var(--border-color);
}

.tab {
  margin-bottom: -2px;
  padding: var(--space-3) var(--space-5);
  font-family: inherit;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  background: none;
  border: none;
  border-bottom: 2px solid transparent;
  cursor: pointer;
  transition: color 0.2s ease;

  &:hover {
    color: var(--text-primary);
  }

  &.active {
    color: var(--color-primary);
    border-bottom-color: var(--color-primary);
  }
}

.tab-content {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
</style>
