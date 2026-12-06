<script setup lang="ts">
import { ref, watch } from 'vue';
import Modal from './Modal.vue';
import { DEFAULT_INDICATORS_CONFIG, type IndicatorsConfig, type MaLineConfig, type SubIndicatorType } from '../../shared/types';
import { validateIndicatorsConfig } from '../composables/useIndicatorConfig';

const props = defineProps<{
  modelValue: boolean;
  config: IndicatorsConfig;
  error: string | null;
  saving: boolean;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  save: [config: IndicatorsConfig];
  reset: [];
}>();

const PALETTE = ['#facc15', '#f472b6', '#38bdf8', '#a78bfa', '#34d399', '#fb923c', '#60a5fa', '#e879f9'];

const draft = ref<IndicatorsConfig>(clone(props.config));
const localError = ref<string | null>(null);

function clone(config: IndicatorsConfig): IndicatorsConfig {
  return JSON.parse(JSON.stringify(config)) as IndicatorsConfig;
}

/** RSI 槽位：不足 3 个时用 0 占位 */
function rsiSlots(config: IndicatorsConfig): number[] {
  return [config.rsi.periods[0] ?? 0, config.rsi.periods[1] ?? 0, config.rsi.periods[2] ?? 0];
}

function resetDraft(): void {
  draft.value = clone(props.config);
  localError.value = null;
}

watch(() => props.modelValue, (visible) => {
  if (visible) resetDraft();
});

watch(() => props.config, () => {
  if (props.modelValue) resetDraft();
}, { deep: true });

function updateMaPeriod(index: number, value: number): void {
  const period = Number.isFinite(value) && value !== 0 ? Math.max(2, Math.min(250, Math.trunc(value))) : 0;
  draft.value.ma.lines[index] = { ...draft.value.ma.lines[index], period };
}

function updateMaVisible(index: number, visible: boolean): void {
  draft.value.ma.lines[index] = { ...draft.value.ma.lines[index], visible };
}

function addMaLine(): void {
  localError.value = null;
  if (draft.value.ma.lines.length >= 8) return;
  const usedPeriods = new Set(draft.value.ma.lines.map(line => line.period));
  let period = 2;
  while (usedPeriods.has(period) && period <= 250) period += 1;
  if (period > 250) return;
  const usedColors = new Set(draft.value.ma.lines.map(line => line.color));
  const color = PALETTE.find(candidate => !usedColors.has(candidate)) ?? PALETTE[draft.value.ma.lines.length % PALETTE.length];
  draft.value.ma.lines = [...draft.value.ma.lines, { period, color, visible: true }];
}

function removeMaLine(period: number): void {
  localError.value = null;
  if (draft.value.ma.lines.length <= 1) return;
  draft.value.ma.lines = draft.value.ma.lines.filter(line => line.period !== period);
}

function isSubPaneEnabled(type: SubIndicatorType): boolean {
  return draft.value.subPanes.includes(type);
}

function toggleSubPane(type: SubIndicatorType, checked: boolean): void {
  localError.value = null;
  if (checked) {
    if (draft.value.subPanes.includes(type)) return;
    if (draft.value.subPanes.length >= 2) {
      localError.value = '副图最多 2 个，请先移除一个副图';
      return;
    }
    draft.value.subPanes = [...draft.value.subPanes, type];
    return;
  }
  draft.value.subPanes = draft.value.subPanes.filter(pane => pane !== type);
}

function updateRsiSlot(index: number, value: number): void {
  const period = Number.isFinite(value) && value !== 0 ? Math.max(2, Math.min(250, Math.trunc(value))) : 0;
  const slots = rsiSlots(draft.value);
  slots[index] = period;
  draft.value.rsi.periods = slots;
}

function submit(): void {
  const periods = draft.value.rsi.periods.filter(period => Number.isInteger(period) && period >= 2);
  const colors = periods.map((_, index) =>
    draft.value.rsi.colors[index] ?? DEFAULT_INDICATORS_CONFIG.rsi.colors[index] ?? '#facc15',
  );
  const next: IndicatorsConfig = {
    ...clone(draft.value),
    rsi: { periods, colors },
  };
  const invalid = validateIndicatorsConfig(next);
  if (invalid) {
    localError.value = invalid;
    return;
  }
  localError.value = null;
  emit('save', next);
}

function close(): void {
  emit('update:modelValue', false);
}

function handleReset(): void {
  resetDraft();
  emit('reset');
}

const maLines = (): MaLineConfig[] => draft.value.ma.lines;
</script>

<template>
  <Modal
    :model-value="props.modelValue"
    title="指标设置"
    width="92%"
    max-width="640px"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div v-if="props.error || localError" class="setting-error" aria-live="polite">{{ props.error || localError }}</div>

    <section class="setting-section">
      <h4 class="setting-title">主图 · 均线</h4>
      <p class="setting-hint">天数范围 2~250，最多 8 条；颜色按固定色板自动分配。</p>
      <div class="ma-rows">
        <div v-for="(line, index) in maLines()" :key="index" class="ma-row">
          <input
            class="ma-checkbox"
            type="checkbox"
            :checked="line.visible"
            :aria-label="`显示 MA${line.period}`"
            @change="updateMaVisible(index, ($event.target as HTMLInputElement).checked)"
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
              @input="updateMaPeriod(index, Number(($event.target as HTMLInputElement).value))"
            />
          </label>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="draft.ma.lines.length <= 1" @click="removeMaLine(line.period)">
            删除
          </button>
        </div>
      </div>
      <button class="btn btn-secondary btn-sm" type="button" :disabled="draft.ma.lines.length >= 8" @click="addMaLine">
        ＋ 添加均线
      </button>
    </section>

    <section class="setting-section">
      <h4 class="setting-title">主图 · BOLL</h4>
      <div class="setting-row">
        <label class="setting-check">
          <input v-model="draft.boll.visible" type="checkbox" />
          <span>显示布林带</span>
        </label>
        <label class="setting-field">
          <span>周期</span>
          <input v-model.number="draft.boll.period" class="input" type="number" min="2" max="250" step="1" />
        </label>
        <label class="setting-field">
          <span>倍数</span>
          <input v-model.number="draft.boll.multiplier" class="input" type="number" min="0.1" max="5" step="0.1" />
        </label>
      </div>
    </section>

    <section class="setting-section">
      <h4 class="setting-title">副图</h4>
      <p class="setting-hint">最多同时显示 2 个副图，勾选顺序即窗格顺序。</p>

      <div class="sub-pane">
        <label class="setting-check">
          <input type="checkbox" :checked="isSubPaneEnabled('macd')" @change="toggleSubPane('macd', ($event.target as HTMLInputElement).checked)" />
          <span>MACD</span>
        </label>
        <div class="setting-row">
          <label class="setting-field">
            <span>快线</span>
            <input v-model.number="draft.macd.fast" class="input" type="number" min="2" max="200" step="1" />
          </label>
          <label class="setting-field">
            <span>慢线</span>
            <input v-model.number="draft.macd.slow" class="input" type="number" min="3" max="300" step="1" />
          </label>
          <label class="setting-field">
            <span>信号</span>
            <input v-model.number="draft.macd.signal" class="input" type="number" min="2" max="100" step="1" />
          </label>
        </div>
      </div>

      <div class="sub-pane">
        <label class="setting-check">
          <input type="checkbox" :checked="isSubPaneEnabled('kdj')" @change="toggleSubPane('kdj', ($event.target as HTMLInputElement).checked)" />
          <span>KDJ</span>
        </label>
        <div class="setting-row">
          <label class="setting-field">
            <span>周期</span>
            <input v-model.number="draft.kdj.period" class="input" type="number" min="2" max="200" step="1" />
          </label>
          <label class="setting-field">
            <span>K</span>
            <input v-model.number="draft.kdj.kPeriod" class="input" type="number" min="2" max="100" step="1" />
          </label>
          <label class="setting-field">
            <span>D</span>
            <input v-model.number="draft.kdj.dPeriod" class="input" type="number" min="2" max="100" step="1" />
          </label>
        </div>
      </div>

      <div class="sub-pane">
        <label class="setting-check">
          <input type="checkbox" :checked="isSubPaneEnabled('rsi')" @change="toggleSubPane('rsi', ($event.target as HTMLInputElement).checked)" />
          <span>RSI</span>
        </label>
        <div class="setting-row">
          <label v-for="(slot, index) in rsiSlots(draft)" :key="index" class="setting-field">
            <span>周期{{ index + 1 }}</span>
            <input class="input" type="number" min="0" max="250" step="1" :value="slot" @input="updateRsiSlot(index, Number(($event.target as HTMLInputElement).value))" />
          </label>
        </div>
      </div>
    </section>

    <template #footer>
      <button class="btn btn-ghost" type="button" :disabled="props.saving" @click="handleReset">恢复默认</button>
      <button class="btn btn-secondary" type="button" @click="close">取消</button>
      <button class="btn btn-primary" type="button" :disabled="props.saving" @click="submit">
        {{ props.saving ? '保存中…' : '保存' }}
      </button>
    </template>
  </Modal>
</template>

<style scoped lang="scss">
.setting-section {
  padding-bottom: var(--space-4);
  margin-bottom: var(--space-4);
  border-bottom: 1px solid var(--border-color-light);

  &:last-of-type {
    padding-bottom: 0;
    margin-bottom: 0;
    border-bottom: none;
  }
}

.setting-title {
  margin: 0 0 var(--space-2);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-semibold);
  color: var(--text-primary);
}

.setting-hint {
  margin: 0 0 var(--space-3);
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.setting-error {
  margin-bottom: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  background: var(--bg-danger-subtle);
  color: var(--color-danger-dark);
  font-size: var(--font-size-xs);
}

.ma-rows {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}

.ma-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.ma-swatch {
  width: 14px;
  height: 14px;
  border-radius: var(--radius-circle);
  border: 1px solid var(--border-color-strong);
}

.ma-period {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--font-size-xs);
  color: var(--text-secondary);

  input { width: 5rem; }
}

.setting-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
  margin-top: var(--space-2);
}

.setting-field {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--font-size-xs);
  color: var(--text-secondary);

  input { width: 5rem; }
}

.setting-check {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--font-size-xs);
  color: var(--text-primary);
}

.sub-pane {
  padding: var(--space-2) 0;

  & + .sub-pane {
    border-top: 1px dashed var(--border-color-light);
  }
}
</style>
