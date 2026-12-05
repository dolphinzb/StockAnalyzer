<script setup lang="ts">
import { ref, watch } from 'vue';
import Modal from './Modal.vue';
import type { MaLineConfig } from '../../shared/types';

const props = defineProps<{
  modelValue: boolean;
  lines: MaLineConfig[];
  error: string | null;
  saving: boolean;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  save: [lines: MaLineConfig[]];
}>();

const PALETTE = ['#facc15', '#f472b6', '#38bdf8', '#a78bfa', '#34d399', '#fb923c', '#60a5fa', '#e879f9'];

const draft = ref<MaLineConfig[]>(props.lines.map(line => ({ ...line })));
const localError = ref<string | null>(null);

watch(() => props.modelValue, (visible) => {
  if (visible) {
    draft.value = props.lines.map(line => ({ ...line }));
    localError.value = null;
  }
});

watch(() => props.lines, (lines) => {
  draft.value = lines.map(line => ({ ...line }));
}, { deep: true });

function updatePeriod(index: number, value: number): void {
  let period: number;
  if (!Number.isFinite(value) || value === 0) {
    period = 0;
  } else {
    period = Math.max(2, Math.min(250, Math.trunc(value)));
  }
  draft.value[index] = { ...draft.value[index], period };
}

function updateVisible(index: number, value: boolean): void {
  draft.value[index] = { ...draft.value[index], visible: value };
}

function addLine(): void {
  localError.value = null;
  if (draft.value.length >= 8) return;
  const usedPeriods = new Set(draft.value.map(line => line.period));
  let period = 2;
  while (usedPeriods.has(period) && period <= 250) period += 1;
  if (period > 250) return;
  const usedColors = new Set(draft.value.map(line => line.color));
  const color = PALETTE.find(candidate => !usedColors.has(candidate)) ?? PALETTE[draft.value.length % PALETTE.length];
  draft.value = [...draft.value, { period, color, visible: true }];
}

function removeLine(period: number): void {
  localError.value = null;
  if (draft.value.length <= 1) return;
  draft.value = draft.value.filter(line => line.period !== period);
}

function submit(): void {
  const lines = draft.value.map(line => ({ ...line }));
  for (const line of lines) {
    if (!Number.isInteger(line.period) || line.period < 2 || line.period > 250) {
      localError.value = '均线天数需为 2~250 之间的整数';
      return;
    }
  }
  const periods = new Set(lines.map(line => line.period));
  if (periods.size !== lines.length) {
    localError.value = '均线天数不可重复';
    return;
  }
  localError.value = null;
  emit('save', lines);
}

function close(): void {
  emit('update:modelValue', false);
}
</script>

<template>
  <Modal
    :model-value="props.modelValue"
    title="均线设置"
    width="90%"
    max-width="560px"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="ma-hint">天数范围 2~250，最多 8 条；颜色按固定色板自动分配。</p>
    <div v-if="props.error || localError" class="ma-error" aria-live="polite">{{ props.error || localError }}</div>
    <div class="ma-rows">
      <div v-for="(line, index) in draft" :key="index" class="ma-row">
        <input
          class="ma-checkbox"
          type="checkbox"
          :checked="line.visible"
          :aria-label="`显示 MA${line.period}`"
          @change="updateVisible(index, ($event.target as HTMLInputElement).checked)"
        />
        <span class="ma-swatch" :style="{ backgroundColor: line.color }"></span>
        <label class="ma-period">
          <span>MA</span>
          <input
            class="input"
            type="number"
            min="2"
            max="250"
            step="1"
            :value="line.period"
            @input="updatePeriod(index, Number(($event.target as HTMLInputElement).value))"
          />
        </label>
        <button
          class="btn btn-ghost btn-sm"
          type="button"
          :disabled="draft.length <= 1"
          @click="removeLine(line.period)"
        >
          删除
        </button>
      </div>
    </div>
    <button
      class="btn btn-secondary btn-sm ma-add"
      type="button"
      :disabled="draft.length >= 8"
      @click="addLine"
    >
      ＋ 添加均线
    </button>
    <template #footer>
      <button class="btn btn-secondary" type="button" @click="close">取消</button>
      <button class="btn btn-primary" type="button" :disabled="props.saving" @click="submit">
        {{ props.saving ? '保存中…' : '保存' }}
      </button>
    </template>
  </Modal>
</template>

<style scoped lang="scss">
.ma-hint { margin: 0 0 var(--space-3); font-size: var(--font-size-xs); color: var(--text-secondary); }
.ma-error { margin-bottom: var(--space-3); padding: var(--space-2) var(--space-3); border-radius: var(--radius-sm); background: var(--bg-danger-subtle); color: var(--color-danger-dark); font-size: var(--font-size-xs); }
.ma-rows { display: flex; flex-direction: column; gap: var(--space-2); }
.ma-row { display: flex; align-items: center; gap: var(--space-3); }
.ma-swatch { width: 14px; height: 14px; border-radius: var(--radius-circle); border: 1px solid var(--border-color-strong); }
.ma-period { display: flex; align-items: center; gap: var(--space-2); font-size: var(--font-size-xs); color: var(--text-secondary); input { width: 5rem; } }
.ma-add { margin-top: var(--space-3); }
</style>
