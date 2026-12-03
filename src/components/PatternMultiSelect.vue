<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import AppIcon from './ui/AppIcon.vue';

interface PatternOption {
  code: string;
  label: string;
}

const props = defineProps<{
  options: PatternOption[];
  modelValue: string[];
}>();

const emit = defineEmits<{
  'update:modelValue': [value: string[]];
}>();

const rootRef = ref<HTMLElement | null>(null);
const isOpen = ref(false);

const allSelected = computed(
  () => props.options.length > 0 && props.modelValue.length === props.options.length
);
const partiallySelected = computed(
  () => props.modelValue.length > 0 && !allSelected.value
);

const triggerText = computed(() => {
  if (props.modelValue.length === 0) return '全部形态';
  if (props.modelValue.length === 1) {
    return props.options.find(option => option.code === props.modelValue[0])?.label ?? '已选 1 项';
  }
  return `已选 ${props.modelValue.length} 项`;
});

function toggle(): void {
  isOpen.value = !isOpen.value;
}

function close(): void {
  isOpen.value = false;
}

function toggleAll(): void {
  emit('update:modelValue', allSelected.value ? [] : props.options.map(option => option.code));
}

function clearAll(): void {
  emit('update:modelValue', []);
}

function toggleOption(code: string): void {
  emit(
    'update:modelValue',
    props.modelValue.includes(code)
      ? props.modelValue.filter(item => item !== code)
      : [...props.modelValue, code]
  );
}

function handleDocumentPointerDown(event: MouseEvent): void {
  if (!rootRef.value?.contains(event.target as Node)) close();
}

function handleKeyDown(event: KeyboardEvent): void {
  if (event.key === 'Escape') close();
}

watch(isOpen, open => {
  if (open) {
    document.addEventListener('mousedown', handleDocumentPointerDown);
    document.addEventListener('keydown', handleKeyDown);
  } else {
    document.removeEventListener('mousedown', handleDocumentPointerDown);
    document.removeEventListener('keydown', handleKeyDown);
  }
});

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', handleDocumentPointerDown);
  document.removeEventListener('keydown', handleKeyDown);
});
</script>

<template>
  <div ref="rootRef" class="pattern-multiselect">
    <button
      type="button"
      class="select trigger"
      :aria-expanded="isOpen"
      aria-haspopup="true"
      aria-label="形态筛选"
      @click="toggle"
    >
      <span class="trigger-text">{{ triggerText }}</span>
      <AppIcon name="chevron-down" :size="16" class="caret" :class="{ flipped: isOpen }" />
    </button>

    <div v-if="isOpen" class="dropdown" role="group" aria-label="选择形态">
      <div class="dropdown-header">
        <label class="option-row select-all">
          <input
            type="checkbox"
            :checked="allSelected"
            :indeterminate.prop="partiallySelected"
            @change="toggleAll"
          />
          <span>全选</span>
        </label>
        <button type="button" class="text-btn" @click="clearAll">清空筛选</button>
      </div>

      <ul class="option-list">
        <li v-for="option in options" :key="option.code">
          <label class="option-row">
            <input
              type="checkbox"
              :value="option.code"
              :checked="modelValue.includes(option.code)"
              @change="toggleOption(option.code)"
            />
            <span>{{ option.label }}</span>
          </label>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped lang="scss">
.pattern-multiselect {
  position: relative;
  display: inline-flex;
}

.trigger {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  width: auto;
  min-width: 7.5rem;
  max-width: 15rem;
  text-align: left;
}

.trigger-text {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.caret {
  flex-shrink: 0;
  color: var(--text-secondary);
  transition: transform 0.15s ease;

  &.flipped {
    transform: rotate(180deg);
  }
}

.dropdown {
  position: absolute;
  top: calc(100% + var(--space-1));
  left: 0;
  z-index: var(--z-dropdown);
  display: flex;
  flex-direction: column;
  min-width: 100%;
  max-width: 20rem;
  overflow: hidden;
  background: var(--bg-primary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md);
}

.dropdown-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--border-color-light);
}

.text-btn {
  padding: 0;
  font-family: inherit;
  font-size: var(--font-size-xs);
  color: var(--color-primary);
  background: none;
  border: none;
  cursor: pointer;

  &:hover {
    text-decoration: underline;
  }
}

.option-list {
  max-height: 20rem;
  padding: var(--space-1) 0;
  margin: 0;
  overflow-y: auto;
  list-style: none;
}

.option-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-3);
  font-size: var(--font-size-sm);
  color: var(--text-primary);
  white-space: nowrap;
  cursor: pointer;

  &:hover {
    background: var(--bg-hover);
  }

  input[type='checkbox'] {
    width: var(--space-4);
    height: var(--space-4);
    margin: 0;
    accent-color: var(--color-primary);
    cursor: pointer;
    flex-shrink: 0;
  }
}
</style>
