<script setup lang="ts">
import type { MaSeries } from '../../shared/types';

const props = defineProps<{
  series: MaSeries[];
}>();

const emit = defineEmits<{
  toggle: [period: number];
  settings: [];
}>();

function latestValue(series: MaSeries): string {
  for (let i = series.values.length - 1; i >= 0; i--) {
    const value = series.values[i];
    if (value != null && Number.isFinite(value)) {
      return value.toFixed(2);
    }
  }
  return '—';
}
</script>

<template>
  <div class="ma-legend">
    <button
      v-for="line in props.series"
      :key="line.period"
      class="ma-legend-item"
      :class="{ 'is-hidden': !line.visible }"
      :style="{ color: line.color }"
      type="button"
      @click="emit('toggle', line.period)"
    >
      MA{{ line.period }}:{{ line.visible ? latestValue(line) : '隐藏' }}
    </button>
    <button
      class="ma-legend-settings"
      type="button"
      title="均线设置"
      aria-label="均线设置"
      @click="emit('settings')"
    >
      ⚙
    </button>
  </div>
</template>

<style scoped lang="scss">
.ma-legend {
  position: absolute;
  top: 6px;
  left: 8px;
  z-index: 5;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--font-size-xs);
  line-height: 1.4;
  pointer-events: none;
}
.ma-legend-item,
.ma-legend-settings {
  padding: 0;
  font: inherit;
  color: inherit;
  background: none;
  border: none;
  cursor: pointer;
  pointer-events: auto;
}
.ma-legend-item.is-hidden {
  color: var(--text-tertiary);
  text-decoration: line-through;
}
.ma-legend-settings {
  color: var(--text-secondary);
  font-size: 14px;
}
</style>
