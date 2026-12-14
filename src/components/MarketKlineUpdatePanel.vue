<script setup lang="ts">
/**
 * K 线行情更新面板
 *
 * 直接调用 market:kline:update（不经过任务调度），支持全市场在市/退市证券或单只证券。
 * 单只更新很快，只显示更新中与结果；全市场显示总体进度与当前阶段，均不展开 6 步清单。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  MARKET_KLINE_UPDATE_STEPS,
  type MarketDataAPI,
  type MarketKlineUpdateProgress,
  type MarketKlineUpdateResult,
  type MarketKlineUpdateScope,
  type MarketKlineUpdateUniverse,
  type SecuritiesDirectoryItem,
} from '../../shared/types';
import {
  buildMarketKlineSearchQuery,
  buildMarketKlineUpdateRequest,
  shouldSyncPanelSelection,
} from '../utils/marketKlineUpdatePanel';

defineOptions({
  name: 'MarketKlineUpdatePanel',
});

const props = withDefaults(
  defineProps<{
    /** 图表 tab 当前选中的证券，用于预填单只更新 */
    selectedCode?: string;
    selectedName?: string;
  }>(),
  {
    selectedCode: '',
    selectedName: '',
  }
);

const emit = defineEmits<{
  updated: [payload: { stockCode: string }];
}>();

declare global {
  interface Window {
    marketDataAPI?: MarketDataAPI;
  }
}

const scope = ref<MarketKlineUpdateScope>('stock');
const universe = ref<MarketKlineUpdateUniverse>('active');
const keywordInput = ref(props.selectedName || props.selectedCode);
const candidates = ref<SecuritiesDirectoryItem[]>([]);
const showCandidates = ref(false);
const selectedCode = ref(props.selectedCode);
const selectedName = ref(props.selectedName);
const resultUniverse = ref<MarketKlineUpdateUniverse>('active');

const universeLabel = computed(() => (universe.value === 'delisted' ? '退市证券' : '在市证券'));
const resultUniverseLabel = computed(() =>
  resultUniverse.value === 'delisted' ? '退市证券' : '在市证券'
);

function toIsoDate(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const today = toIsoDate(new Date());

/** 默认区间为当天；需要补历史时由用户自行调整起始日期 */
const startDate = ref(today);
const endDate = ref(today);

const running = ref(false);
const progress = ref<MarketKlineUpdateProgress | null>(null);
const result = ref<MarketKlineUpdateResult | null>(null);
const error = ref<string | null>(null);
const now = ref(Date.now());

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let searchSeq = 0;
let elapsedTimer: ReturnType<typeof setInterval> | null = null;
let unsubscribe: (() => void) | null = null;

const canStart = computed(
  () =>
    !running.value &&
    startDate.value !== '' &&
    endDate.value !== '' &&
    startDate.value <= endDate.value &&
    (scope.value === 'market' || selectedCode.value !== '')
);

const percent = computed(() => {
  const total = progress.value?.total ?? 0;
  const processed = progress.value?.processed ?? 0;
  if (total <= 0) {
    return 0;
  }
  return Math.min(100, Math.round((processed / total) * 100));
});

const currentStage = computed(
  () => progress.value?.steps.find(step => step.status === 'running')?.label ?? ''
);

const currentStock = computed(() => {
  const name = progress.value?.currentStockName ?? '';
  const code = progress.value?.currentStockCode ?? '';
  if (name && code) {
    return `${name}（${code}）`;
  }
  return name || code;
});

const elapsedText = computed(() => {
  const session = progress.value;
  if (!running.value || !session) {
    return '';
  }
  const seconds = Math.max(0, Math.floor((now.value - sessionStartAt) / 1000));
  return `已用 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
});

const rangeText = computed(() => {
  const first = result.value?.firstDate;
  const latest = result.value?.latestDate;
  return first && latest ? `${first} ~ ${latest}` : '';
});

let sessionStartAt = Date.now();

function onKeywordInput(event: Event): void {
  const value = (event.target as HTMLInputElement).value;
  keywordInput.value = value;
  selectedCode.value = '';
  selectedName.value = '';
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void searchSecurities(value.trim());
  }, 300);
}

async function searchSecurities(keyword: string): Promise<void> {
  const api = window.marketDataAPI;
  if (!api) {
    showCandidates.value = false;
    return;
  }
  const seq = ++searchSeq;
  try {
    const page = await api.listSecurities(buildMarketKlineSearchQuery(keyword));
    if (seq !== searchSeq) {
      return;
    }
    candidates.value = page.items;
    showCandidates.value = page.items.length > 0;
  } catch {
    if (seq !== searchSeq) {
      return;
    }
    candidates.value = [];
    showCandidates.value = false;
  }
}

function selectSecurity(item: SecuritiesDirectoryItem): void {
  selectedCode.value = item.code;
  selectedName.value = item.name;
  keywordInput.value = item.name;
  candidates.value = [];
  showCandidates.value = false;
}

/** 图表 tab 选中证券变化时同步到面板，空选中不覆盖用户当前输入 */
watch(
  () => [props.selectedCode, props.selectedName] as const,
  ([code, name]) => {
    if (!shouldSyncPanelSelection(selectedCode.value, selectedName.value, code, name)) {
      return;
    }
    selectedCode.value = code;
    selectedName.value = name;
    keywordInput.value = name || code;
    candidates.value = [];
    showCandidates.value = false;
  }
);

function applyProgress(next: MarketKlineUpdateProgress): void {
  if (!running.value) {
    return;
  }
  progress.value = next;
  if (next.stage === 'done') {
    running.value = false;
    result.value = next.result ?? null;
    if (next.error && !next.result) {
      error.value = next.error;
    }
    stopElapsedTimer();
  }
}

function startElapsedTimer(): void {
  stopElapsedTimer();
  now.value = Date.now();
  elapsedTimer = setInterval(() => {
    now.value = Date.now();
  }, 1000);
}

function stopElapsedTimer(): void {
  if (elapsedTimer !== null) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

async function startUpdate(): Promise<void> {
  const api = window.marketDataAPI;
  if (!api) {
    error.value = '行情库 API 不可用';
    return;
  }
  if (!canStart.value) {
    return;
  }

  error.value = null;
  result.value = null;
  resultUniverse.value = universe.value;
  running.value = true;
  sessionStartAt = Date.now();
  progress.value = {
    stage: 'running',
    scope: scope.value,
    steps: MARKET_KLINE_UPDATE_STEPS.map(({ id, label }) => ({
      id,
      label,
      status: 'pending',
    })),
    total: scope.value === 'market' ? 0 : 1,
    processed: 0,
    successCount: 0,
    failedCount: 0,
    currentStockCode: selectedCode.value || null,
    currentStockName: selectedName.value || null,
  };
  startElapsedTimer();

  try {
    const updateResult = await api.updateKline(
      buildMarketKlineUpdateRequest({
        scope: scope.value,
        universe: universe.value,
        selectedCode: selectedCode.value,
        startDate: startDate.value,
        endDate: endDate.value,
      })
    );
    result.value = updateResult;
    if (!updateResult.success) {
      error.value = updateResult.error ?? '更新失败';
    } else if (scope.value === 'stock' && selectedCode.value) {
      emit('updated', { stockCode: selectedCode.value });
    }
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : String(caught);
  } finally {
    running.value = false;
    stopElapsedTimer();
  }
}

onMounted(() => {
  unsubscribe = window.marketDataAPI?.onKlineUpdateProgress(applyProgress) ?? null;
});

onBeforeUnmount(() => {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  stopElapsedTimer();
  unsubscribe?.();
  unsubscribe = null;
});
</script>

<template>
  <section class="update-panel">
    <div class="scope-row">
      <span class="field-label">范围</span>
      <button
        class="btn btn-sm"
        :class="scope === 'stock' ? 'btn-primary' : 'btn-secondary'"
        :disabled="running"
        @click="scope = 'stock'"
      >
        单只证券
      </button>
      <button
        class="btn btn-sm"
        :class="scope === 'market' ? 'btn-primary' : 'btn-secondary'"
        :disabled="running"
        @click="scope = 'market'"
      >
        全市场
      </button>
    </div>

    <div class="form-row">
      <div v-if="scope === 'stock'" class="search-block">
        <label class="filter-field">
          <span class="filter-label">证券</span>
          <input
            class="input"
            type="search"
            placeholder="代码或名称，如 600519 / 银行"
            :value="keywordInput"
            :disabled="running"
            @input="onKeywordInput"
            @keydown.esc="showCandidates = false"
          />
        </label>
        <div v-if="showCandidates && candidates.length" class="candidate-list">
          <button
            v-for="item in candidates"
            :key="item.code"
            class="candidate-item btn btn-ghost btn-sm"
            @click="selectSecurity(item)"
          >
            <span class="candidate-code">{{ item.code }}</span>
            <span>{{ item.name }}</span>
            <span class="candidate-status" :class="{ 'is-delisted': !item.isActive }">
              {{ item.isActive ? '在市' : '退市' }}
            </span>
            <span class="candidate-exchange">{{ item.exchange }}</span>
          </button>
        </div>
      </div>

      <div v-if="scope === 'market'" class="filter-field">
        <span class="filter-label">证券状态</span>
        <div class="status-toggle">
          <button
            class="btn btn-sm"
            :class="universe === 'active' ? 'btn-primary' : 'btn-secondary'"
            :disabled="running"
            @click="universe = 'active'"
          >
            在市
          </button>
          <button
            class="btn btn-sm"
            :class="universe === 'delisted' ? 'btn-primary' : 'btn-secondary'"
            :disabled="running"
            @click="universe = 'delisted'"
          >
            退市
          </button>
        </div>
      </div>

      <label class="filter-field">
        <span class="filter-label">起始日期</span>
        <input v-model="startDate" class="input date-input" type="date" :disabled="running" />
      </label>
      <label class="filter-field">
        <span class="filter-label">截止日期</span>
        <input v-model="endDate" class="input date-input" type="date" :disabled="running" />
      </label>

      <button class="btn btn-primary" :disabled="!canStart" @click="startUpdate">
        {{ running ? '更新中…' : '开始更新' }}
      </button>
    </div>

    <div v-if="running && scope === 'stock'" class="single-status" aria-live="polite">
      <span class="spinner"></span>
      <span>正在更新 {{ selectedName || selectedCode }}…</span>
    </div>

    <div v-if="scope === 'market' && (running || progress)" class="market-progress">
      <div class="progress-track">
        <div class="progress-bar" :style="{ width: `${percent}%` }"></div>
      </div>
      <p class="progress-line" aria-live="polite">
        已处理 {{ progress?.processed ?? 0 }}/{{ progress?.total ?? 0 }}（{{ universeLabel }}）
        · 成功 {{ progress?.successCount ?? 0 }}
        · 失败 {{ progress?.failedCount ?? 0 }}
        <template v-if="currentStock"> · 当前 {{ currentStock }}</template>
        <template v-if="currentStage"> · {{ currentStage }}</template>
        <template v-if="elapsedText"> · {{ elapsedText }}</template>
      </p>
    </div>

    <div
      v-if="!running && result"
      class="update-result"
      :class="result.success ? 'result-success' : 'result-error'"
    >
      <p v-if="result.success">
        <template v-if="result.scope === 'market'">
          更新完成（{{ resultUniverseLabel }}）：成功 {{ result.successCount ?? 0 }} 只，失败
          {{ result.failedCount ?? 0 }} 只，写入 {{ result.barsWritten ?? 0 }} 条<template
            v-if="rangeText"
            >（{{ rangeText }}）</template
          >
        </template>
        <template v-else-if="(result.barsWritten ?? 0) > 0">
          更新完成：写入 {{ result.barsWritten }} 条<template v-if="rangeText">（{{ rangeText }}）</template>
        </template>
        <template v-else>更新完成：该区间没有可写入的日线</template>
      </p>
      <p v-else>{{ result.error ?? error ?? '更新失败' }}</p>
      <div v-if="result.failed?.length" class="failure-block">
        <p class="failure-title">失败 {{ result.failed.length }} 只（全部列出）</p>
        <ul class="failure-list">
          <li v-for="item in result.failed" :key="item.stockCode">
            {{ item.stockCode }} {{ item.stockName ?? '' }}：{{ item.error }}
          </li>
        </ul>
      </div>
    </div>

    <p v-if="!running && error && !result" class="alert alert-danger">{{ error }}</p>
  </section>
</template>

<style scoped lang="scss">
.update-panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  background-color: var(--bg-primary);
}

.scope-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.field-label {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.scope-hint {
  font-size: var(--font-size-xs);
  color: var(--text-tertiary);
}

.form-row {
  display: flex;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: var(--space-3);
}

.search-block {
  position: relative;
  width: 18rem;
}

.filter-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  flex-shrink: 0;
}

.filter-label {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
  white-space: nowrap;
}

.status-toggle {
  display: flex;
  gap: var(--space-1);
}

.date-input {
  width: 10rem;
}

.candidate-list {
  position: absolute;
  top: 100%;
  left: 0;
  z-index: 20;
  width: 100%;
  max-height: 15rem;
  overflow-y: auto;
  background: var(--bg-primary);
  border: 1px solid var(--border-color-strong);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md);
}

.candidate-item {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: var(--space-2);
  width: 100%;
  height: auto;
  padding: var(--space-2) var(--space-3);
  border-radius: 0;
  border-bottom: 1px solid var(--border-color-light);
  text-align: left;

  &:last-child {
    border-bottom: none;
  }
}

.candidate-code {
  font-family: monospace;
  color: var(--text-secondary);
}

.candidate-status {
  font-size: var(--font-size-xs);
  color: var(--text-tertiary);

  &.is-delisted {
    color: var(--color-warning, var(--color-danger));
  }
}

.candidate-exchange {
  margin-left: auto;
  font-size: var(--font-size-xs);
  color: var(--text-tertiary);
}


.single-status {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.spinner {
  display: inline-block;
  width: 16px;
  height: 16px;
  border: 2px solid var(--border-color-light);
  border-top-color: var(--color-info);
  border-radius: var(--radius-circle);
  animation: spin 0.8s linear infinite;
}

.market-progress {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.progress-track {
  height: 8px;
  overflow: hidden;
  background-color: var(--bg-tertiary);
  border-radius: var(--radius-pill);
}

.progress-bar {
  height: 100%;
  background-color: var(--color-primary);
  border-radius: var(--radius-pill);
  transition: width 0.2s ease;
}

.progress-line {
  margin: 0;
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.update-result {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  font-size: var(--font-size-sm);

  p {
    margin: 0;
  }

  &.result-success {
    color: var(--color-success);
    background-color: var(--bg-success-subtle);
    border: 1px solid var(--color-success);
  }

  &.result-error {
    color: var(--color-danger-dark);
    background-color: var(--bg-danger-subtle);
    border: 1px solid var(--color-danger);
  }
}

.failure-block {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin-top: var(--space-2);
}

.failure-title {
  margin: 0;
  font-size: var(--font-size-xs);
  font-weight: 600;
  color: var(--color-danger-dark);
}

.failure-list {
  margin: 0;
  padding-left: var(--space-4);
  // 失败清单全量返回，用固定高度滚动避免长列表撑爆面板
  max-height: 200px;
  overflow-y: auto;
  font-size: var(--font-size-xs);
  word-break: break-all;
}

.alert {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  font-size: var(--font-size-xs);

  &.alert-danger {
    color: var(--color-danger-dark);
    background-color: var(--bg-danger-subtle);
    border: 1px solid var(--color-danger);
  }
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
