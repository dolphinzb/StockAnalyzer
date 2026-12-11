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
  <div class="grid-view">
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

    <div class="tab-content tab-content-padded">
      <KeepAlive>
        <component :is="activeComponent" />
      </KeepAlive>
    </div>
  </div>
</template>

<style scoped lang="scss">
// 带标签页的页面骨架：标签栏贴边，内边距由标签内容自己提供
.grid-view {
  display: flex;
  flex-direction: column;
  height: 100%;
}


</style>
