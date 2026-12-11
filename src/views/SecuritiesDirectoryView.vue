<script setup lang="ts">
/**
 * 股票列表页：浏览本地行情库 market_data.db 的证券名录（不含实时行情）。
 * 数据只经 market:securities:list 获取；加入自选复用 StockEditor 填写阈值。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
import Modal from '../components/Modal.vue';
import StockEditor from '../components/StockEditor.vue';
import { useNavigation } from '../composables/useNavigation';
import { useToast } from '../composables/useToast';
import { useSecuritiesUpdate } from '../composables/useSecuritiesUpdate';
import {
  acknowledgeRefreshSession,
  refreshSession,
  refreshVisible,
} from '../stores/securitiesRefresh';
import { useWatchlistStore } from '../stores/watchlist';
import type { AddStockInput } from '../types';
import type {
  MarketDataAPI,
  MarketSuspensionStatus,
  SecuritiesDirectoryItem,
  SecuritiesExchangeFilter,
  SecuritiesRefreshStep,
  SecuritiesRefreshStepStatus,
  SecuritiesStatusFilter,
  SecuritiesTypeFilter,
  SuspensionDataState,
} from '../../shared/types';

defineOptions({
  name: 'SecuritiesDirectoryView',
});

declare global {
  interface Window {
    marketDataAPI?: MarketDataAPI;
  }
}

const { navigate, navigateToMarketKline } = useNavigation();
const { showToast } = useToast();
const watchlistStore = useWatchlistStore();

const keywordInput = ref('');
const keyword = ref('');
const type = ref<SecuritiesTypeFilter>('ALL');
const exchange = ref<SecuritiesExchangeFilter>('ALL');
const status = ref<SecuritiesStatusFilter>('active');
const page = ref(1);
const pageSize = ref(50);
const jumpPage = ref<number | null>(null);

const items = ref<SecuritiesDirectoryItem[]>([]);
const total = ref(0);
const loading = ref(false);
const error = ref<string | null>(null);
const saveError = ref<string | null>(null);
const hasLoaded = ref(false);
const calendarUpdating = ref(false);

let requestSeq = 0;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

const totalPages = computed(() => Math.max(1, Math.ceil(total.value / pageSize.value)));
const hasFilters = computed(
  () =>
    keyword.value.trim() !== '' ||
    type.value !== 'ALL' ||
    exchange.value !== 'ALL' ||
    status.value !== 'active'
);
const showEmpty = computed(
  () => hasLoaded.value && !error.value && !loading.value && total.value === 0
);
const showUnsynced = computed(() => showEmpty.value && !hasFilters.value);
const showNoMatch = computed(() => showEmpty.value && hasFilters.value);

const watchlistCodes = computed(
  () => new Set(watchlistStore.stocks.map((stock) => normalizeCode(stock.stockCode)))
);

const editorVisible = ref(false);
const editorCode = ref('');
const editorName = ref('');

function normalizeCode(code: string): string {
  return code.replace(/^(sh|sz|bj)/i, '').trim();
}

function inWatchlist(code: string): boolean {
  return watchlistCodes.value.has(normalizeCode(code));
}

function dateOrDash(value: string | null): string {
  return value || '—';
}

function exchangeLabel(value: SecuritiesDirectoryItem['exchange']): string {
  if (value === 'SH') {
    return '沪';
  }
  if (value === 'SZ') {
    return '深';
  }
  return '北';
}

function typeLabel(value: SecuritiesDirectoryItem['type']): string {
  return value === 'FUND' ? '基金' : '股票';
}

async function loadPage(): Promise<void> {
  const seq = ++requestSeq;
  loading.value = true;
  error.value = null;
  const api = window.marketDataAPI;
  if (!api) {
    error.value = '行情库 API 不可用';
    loading.value = false;
    hasLoaded.value = true;
    return;
  }
  try {
    const result = await api.listSecurities({
      keyword: keyword.value,
      type: type.value,
      exchange: exchange.value,
      status: status.value,
      page: page.value,
      pageSize: pageSize.value,
    });
    if (seq !== requestSeq) {
      return;
    }
    items.value = result.items;
    total.value = result.total;
    hasLoaded.value = true;
    jumpPage.value = null;
  } catch (caught) {
    if (seq !== requestSeq) {
      return;
    }
    error.value = caught instanceof Error ? caught.message : String(caught);
    hasLoaded.value = true;
  } finally {
    if (seq === requestSeq) {
      loading.value = false;
    }
  }
}

const { updating, update: updateSecurities } = useSecuritiesUpdate({
  getApi: () => window.marketDataAPI,
  showToast,
  reload: () => loadPage(),
});

const now = ref(Date.now());
let elapsedTimer: ReturnType<typeof setInterval> | null = null;

const updateDisabled = computed(() => loading.value || updating.value || refreshSession.value?.running === true);
const stepTotal = computed(() => refreshSession.value?.steps.length ?? 0);
const stepDoneCount = computed(
  () => refreshSession.value?.steps.filter(step => step.status === 'done').length ?? 0
);
const stepFailedCount = computed(
  () => refreshSession.value?.steps.filter(step => step.status === 'failed').length ?? 0
);
const industryStep = computed(
  () => refreshSession.value?.steps.find(step => step.id === 'industry') ?? null
);
const industryRunning = computed(() => industryStep.value?.status === 'running');
const industryProcessed = computed(() => refreshSession.value?.processed ?? 0);
const industryTotal = computed(() => refreshSession.value?.total ?? 0);
const progressPercent = computed(() => {
  if (industryTotal.value <= 0) {
    return 0;
  }
  return Math.min(100, Math.round((industryProcessed.value / industryTotal.value) * 100));
});
const elapsedText = computed(() => {
  const session = refreshSession.value;
  if (!session) {
    return '';
  }
  const seconds = Math.max(0, Math.floor((now.value - session.startedAt) / 1000));
  return `已用 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
});

function stepStatusLabel(status: SecuritiesRefreshStepStatus): string {
  if (status === 'running') {
    return '进行中';
  }
  if (status === 'done') {
    return '已完成';
  }
  if (status === 'failed') {
    return '失败';
  }
  return '等待中';
}

function stepDurationText(step: SecuritiesRefreshStep): string {
  const elapsedMs =
    step.status === 'running' && step.startedAt
      ? now.value - step.startedAt
      : step.durationMs;
  if (elapsedMs === undefined || Number.isNaN(elapsedMs)) {
    return '';
  }
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}

function onKeywordInput(event: Event): void {
  const value = (event.target as HTMLInputElement).value;
  keywordInput.value = value;
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    keyword.value = value.trim();
    page.value = 1;
    void loadPage();
  }, 300);
}

function onTypeChange(event: Event): void {
  type.value = (event.target as HTMLSelectElement).value as SecuritiesTypeFilter;
  page.value = 1;
  void loadPage();
}

function onExchangeChange(event: Event): void {
  exchange.value = (event.target as HTMLSelectElement).value as SecuritiesExchangeFilter;
  page.value = 1;
  void loadPage();
}

function onStatusChange(event: Event): void {
  status.value = (event.target as HTMLSelectElement).value as SecuritiesStatusFilter;
  page.value = 1;
  void loadPage();
}

function onPageSizeChange(event: Event): void {
  pageSize.value = Number((event.target as HTMLSelectElement).value);
  page.value = 1;
  void loadPage();
}

function goToPage(target: number): void {
  if (target < 1 || target > totalPages.value || target === page.value) {
    return;
  }
  page.value = target;
  void loadPage();
}

function jumpToPage(): void {
  const target = Number(jumpPage.value);
  if (!Number.isFinite(target)) {
    return;
  }
  goToPage(Math.min(totalPages.value, Math.max(1, Math.trunc(target))));
}

function clearFilters(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  keywordInput.value = '';
  keyword.value = '';
  type.value = 'ALL';
  exchange.value = 'ALL';
  status.value = 'active';
  page.value = 1;
  void loadPage();
}

function openEditor(item: SecuritiesDirectoryItem): void {
  editorCode.value = item.code;
  editorName.value = item.name;
  editorVisible.value = true;
}

async function handleEditorSave(input: AddStockInput): Promise<void> {
  saveError.value = null;
  try {
    await watchlistStore.addStock(input);
    editorVisible.value = false;
  } catch (caught) {
    saveError.value = caught instanceof Error ? caught.message : String(caught);
  }
}

function goToMarketData(): void {
  navigate('market-data');
}

async function updateCalendar(): Promise<void> {
  if (calendarUpdating.value) {
    return;
  }
  const api = window.marketDataAPI;
  if (!api) {
    showToast('行情库 API 不可用，请重启应用', 'error');
    return;
  }
  calendarUpdating.value = true;
  try {
    const result = await api.refreshCalendar();
    if (!result.success) {
      showToast(result.error ?? '更新交易日历失败', 'error');
      return;
    }
    showToast(`交易日历更新完成：写入 ${result.written ?? 0} 个交易日`, 'success');
  } catch (caught) {
    showToast(caught instanceof Error ? caught.message : String(caught), 'error');
  } finally {
    calendarUpdating.value = false;
  }
}

const showSuspensionModal = ref(false);
const suspensionStatus = ref<MarketSuspensionStatus | null>(null);
const suspensionError = ref<string | null>(null);
const suspensionRefreshing = ref(false);

const SUSPENSION_STATE_LABELS: Record<SuspensionDataState, string> = {
  ok: '已同步',
  stale: '已过期',
  unavailable: '不可用',
};

const suspensionState = computed<SuspensionDataState>(
  () => suspensionStatus.value?.dataState ?? 'unavailable'
);
const suspensionUpdatedAt = computed(() => suspensionStatus.value?.updatedAt ?? null);

/** ISO 时间 → 本地可读时间 */
function formatDateTime(value: string | null): string {
  if (!value) {
    return '—';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  const pad = (part: number): string => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

async function loadSuspensionStatus(): Promise<void> {
  const api = window.marketDataAPI;
  if (!api) {
    return;
  }
  try {
    suspensionStatus.value = await api.getSuspensionStatus();
  } catch (caught) {
    suspensionError.value = caught instanceof Error ? caught.message : String(caught);
  }
}

/** 直接刷新停复牌数据，不经过任务调度；single-flight 由前端状态与后端共同保证 */
async function reloadSuspensions(): Promise<void> {
  if (suspensionRefreshing.value) {
    return;
  }
  const api = window.marketDataAPI;
  if (!api) {
    showToast('行情库 API 不可用，请重启应用', 'error');
    return;
  }
  suspensionRefreshing.value = true;
  try {
    const result = await api.refreshSuspensions();
    suspensionError.value = result.success ? null : result.error ?? '刷新停复牌数据失败';
  } catch (caught) {
    suspensionError.value = caught instanceof Error ? caught.message : String(caught);
  } finally {
    suspensionRefreshing.value = false;
    await loadSuspensionStatus();
  }
}

async function openSuspensionModal(): Promise<void> {
  showSuspensionModal.value = true;
  suspensionError.value = null;
  await reloadSuspensions();
}

onMounted(() => {
  void loadPage();
  elapsedTimer = setInterval(() => {
    now.value = Date.now();
  }, 1000);
});

onUnmounted(() => {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (elapsedTimer !== null) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
});
</script>

<template>
  <div class="page securities-directory-view">
    <header class="page-header">
      <div class="title-block">
        <h1 class="page-title">股票列表</h1>
        <span class="page-subtitle">本地行情库中的全市场证券名录</span>
      </div>
      <div class="header-actions">
        <span v-if="hasLoaded && !error" class="result-count">共 {{ total }} 只证券</span>
        <button
          type="button"
          class="text-link"
          :class="{ 'text-link-warning': suspensionState !== 'ok' }"
          :title="
            suspensionState === 'ok'
              ? '查看当日停复牌'
              : `停复牌数据${SUSPENSION_STATE_LABELS[suspensionState]}`
          "
          @click="openSuspensionModal"
        >
          当日停复牌
        </button>
        <button
          class="btn btn-secondary"
          :disabled="calendarUpdating || updateDisabled"
          @click="updateCalendar"
        >
          {{ calendarUpdating ? '更新中…' : '更新交易日历' }}
        </button>
        <button class="btn btn-primary" :disabled="updateDisabled" @click="updateSecurities">
          {{ refreshSession?.running ? '更新中…' : '更新股票列表' }}
        </button>
      </div>
    </header>

    <section class="toolbar">
      <label class="filter-field filter-keyword">
        <span class="filter-label">关键字</span>
        <input
          class="input search-input"
          type="search"
          placeholder="代码或名称，如 600519 / 银行"
          :value="keywordInput"
          @input="onKeywordInput"
        />
      </label>
      <label class="filter-field">
        <span class="filter-label">类型</span>
        <select class="select" :value="type" @change="onTypeChange">
          <option value="ALL">全部类型</option>
          <option value="STOCK">股票</option>
          <option value="FUND">基金</option>
        </select>
      </label>
      <label class="filter-field">
        <span class="filter-label">交易所</span>
        <select class="select" :value="exchange" @change="onExchangeChange">
          <option value="ALL">全部交易所</option>
          <option value="SH">沪市</option>
          <option value="SZ">深市</option>
          <option value="BJ">北交所</option>
        </select>
      </label>
      <label class="filter-field">
        <span class="filter-label">状态</span>
        <select class="select" :value="status" @change="onStatusChange">
          <option value="active">仅在市</option>
          <option value="all">含退市</option>
        </select>
      </label>
      <span v-if="loading" class="loading-hint">加载中…</span>
    </section>

    <p v-if="error || saveError" class="alert alert-danger">
      <span>{{ error ? `查询失败：${error}` : `加入自选失败：${saveError}` }}</span>
      <button class="btn btn-secondary" @click="error ? loadPage() : (saveError = null)">
        {{ error ? '重试' : '关闭' }}
      </button>
    </p>

    <div v-else-if="showUnsynced" class="empty-state">
      <h2>行情库尚未同步</h2>
      <p>证券名录为空。请先在「行情库」页执行全量回填，完成后即可在此浏览股票列表。</p>
      <button class="btn btn-primary" @click="goToMarketData">前往行情库</button>
    </div>

    <div v-else-if="showNoMatch" class="empty-state">
      <h2>无匹配证券</h2>
      <p>当前关键字或筛选条件下没有结果，试试放宽条件。</p>
      <button class="btn btn-secondary" @click="clearFilters">清空筛选</button>
    </div>

    <section v-else class="panel table-panel">
      <table class="result-table">
        <thead>
          <tr>
            <th>代码</th>
            <th>名称</th>
            <th>类型</th>
            <th>交易所</th>
            <th>行业</th>
            <th>上市日期</th>
            <th>退市日期</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in items" :key="item.code">
            <td class="code-cell">{{ item.code }}</td>
            <td>{{ item.name }}</td>
            <td>{{ typeLabel(item.type) }}</td>
            <td>{{ exchangeLabel(item.exchange) }}</td>
            <td>{{ item.industry ?? '—' }}</td>
            <td>{{ dateOrDash(item.listDate) }}</td>
            <td>{{ dateOrDash(item.delistDate) }}</td>
            <td>
              <span class="status-badge" :class="item.isActive ? 'status-active' : 'status-delisted'">
                {{ item.isActive ? '在市' : '已退市' }}
              </span>
            </td>
            <td>
              <div class="row-actions">
                <button
                  class="btn btn-secondary btn-sm"
                  :disabled="inWatchlist(item.code)"
                  @click="openEditor(item)"
                >
                  {{ inWatchlist(item.code) ? '已在自选' : '加入自选' }}
                </button>
                <button class="btn btn-secondary btn-sm" @click="navigateToMarketKline(item.code)">
                  查看K线
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-if="items.length === 0 && loading" class="empty">加载中…</p>
    </section>

    <footer v-if="!error && !showUnsynced && !showNoMatch" class="pagination">
      <button class="btn btn-secondary" :disabled="page <= 1 || loading" @click="goToPage(page - 1)">
        上一页
      </button>
      <span class="page-indicator">第 {{ page }} / {{ totalPages }} 页</span>
      <button
        class="btn btn-secondary"
        :disabled="page >= totalPages || loading"
        @click="goToPage(page + 1)"
      >
        下一页
      </button>
      <span class="jump-block">
        跳至
        <input
          v-model.number="jumpPage"
          class="input jump-input"
          type="number"
          min="1"
          :max="totalPages"
          @keyup.enter="jumpToPage"
        />
        页
        <button class="btn btn-secondary btn-sm" :disabled="loading" @click="jumpToPage">跳转</button>
      </span>
      <span class="page-size-block">
        每页
        <select class="select select-small" :value="pageSize" @change="onPageSizeChange">
          <option :value="20">20</option>
          <option :value="50">50</option>
          <option :value="100">100</option>
        </select>
        条
      </span>
    </footer>

    <Modal
      :model-value="refreshVisible"
      title="更新股票列表"
      :closable="!refreshSession?.running"
      :close-on-overlay-click="false"
      :allow-navigation="true"
      max-width="520px"
      @close="acknowledgeRefreshSession"
    >
      <div class="refresh-progress">
        <p class="refresh-summary" aria-live="polite">
          步骤 {{ stepDoneCount }}/{{ stepTotal }}
          <template v-if="industryTotal > 0"> · 行业 {{ industryProcessed }}/{{ industryTotal }}</template>
          <template v-if="stepFailedCount > 0"> · {{ stepFailedCount }} 步失败</template>
          · {{ elapsedText }}
        </p>
        <ul class="step-list">
          <li
            v-for="step in refreshSession?.steps ?? []"
            :key="step.id"
            class="step-item"
            :class="`step-${step.status}`"
            :title="stepStatusLabel(step.status)"
          >
            <span class="step-dot" aria-hidden="true"></span>
            <span class="step-label">{{ step.label }}</span>
            <span class="step-meta">
              <template
                v-if="step.id === 'industry' && step.status === 'running' && industryTotal > 0"
              >
                {{ industryProcessed }} / {{ industryTotal }}
              </template>
              <template v-else-if="step.count !== undefined">{{ step.count }} 只</template>
              <template v-if="step.status === 'running' && step.startedAt">
                · 已运行 {{ stepDurationText(step) }}
              </template>
              <template v-else-if="step.durationMs !== undefined">
                · {{ stepDurationText(step) }}
              </template>
            </span>
            <span v-if="step.error" class="step-error">{{ step.error }}</span>
          </li>
        </ul>
        <div v-if="industryRunning && industryTotal > 0" class="progress-track">
          <div class="progress-bar" :style="{ width: `${progressPercent}%` }"></div>
        </div>
        <p v-if="industryRunning" class="refresh-detail">
          行业 {{ industryProcessed }} / {{ industryTotal }}（{{ progressPercent }}%）
        </p>
        <template v-if="!refreshSession?.running && refreshSession?.result">
          <p
            class="refresh-detail"
            :class="refreshSession.result.success ? 'result-success' : 'result-error'"
          >
            {{ refreshSession.result.error ?? `名录 ${refreshSession.result.total ?? 0} 只，行业 ${refreshSession.result.industryUpdated ?? 0} 只已更新` }}
          </p>
        </template>
      </div>
      <template #footer>
        <button
          v-if="!refreshSession?.running"
          class="btn btn-primary"
          @click="acknowledgeRefreshSession"
        >
          关闭
        </button>
      </template>
    </Modal>

    <Modal
      v-model="showSuspensionModal"
      title="当日停复牌"
      width="90%"
      max-width="920px"
      :close-on-overlay-click="true"
    >
      <div class="suspension-modal">
        <div class="suspension-meta">
          <span>数据日期：{{ suspensionStatus?.latestTradeDate ?? '—' }}</span>
          <span>数据状态：{{ SUSPENSION_STATE_LABELS[suspensionState] }}</span>
          <span>最近同步：{{ formatDateTime(suspensionUpdatedAt) }}</span>
        </div>

        <p v-if="suspensionError" class="alert alert-warning">
          停复牌数据刷新失败：{{ suspensionError }}
        </p>
        <p v-if="suspensionState !== 'ok'" class="alert alert-warning">
          停复牌数据{{ SUSPENSION_STATE_LABELS[suspensionState] }}，请点击「刷新停复牌数据」更新后再查看。
        </p>

        <div class="suspension-summary">
          <div class="stat-card">
            <span class="stat-label">当日停牌</span>
            <strong class="stat-value">{{ suspensionStatus?.suspendedCount ?? 0 }}</strong>
          </div>
          <div class="stat-card">
            <span class="stat-label">当日新增停牌</span>
            <strong class="stat-value">{{ suspensionStatus?.newlySuspendedCount ?? 0 }}</strong>
          </div>
          <div class="stat-card">
            <span class="stat-label">当日复牌</span>
            <strong class="stat-value stat-success">{{ suspensionStatus?.resumedCount ?? 0 }}</strong>
          </div>
        </div>

        <div class="suspension-block">
          <h3>停牌清单</h3>
          <div v-if="(suspensionStatus?.suspended?.length ?? 0) > 0" class="table-scroll">
            <table class="failed-table">
              <thead>
                <tr>
                  <th>股票代码</th>
                  <th>名称</th>
                  <th>停牌时间</th>
                  <th>预计复牌</th>
                  <th>停牌原因</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="item in suspensionStatus?.suspended ?? []" :key="`${item.stockCode}:${item.suspendDate}`">
                  <td>{{ item.stockCode }}</td>
                  <td>{{ item.stockName }}</td>
                  <td>{{ item.suspendDate }}</td>
                  <td>{{ item.expectedResumeDate ?? '—' }}</td>
                  <td>{{ item.reason ?? '—' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="empty">当日无停牌股票</p>
        </div>

        <div class="suspension-block">
          <h3>复牌清单</h3>
          <div v-if="(suspensionStatus?.resumed?.length ?? 0) > 0" class="table-scroll">
            <table class="failed-table">
              <thead>
                <tr>
                  <th>股票代码</th>
                  <th>名称</th>
                  <th>停牌时间</th>
                  <th>实际复牌</th>
                  <th>停牌原因</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="item in suspensionStatus?.resumed ?? []" :key="`${item.stockCode}:${item.suspendDate}`">
                  <td>{{ item.stockCode }}</td>
                  <td>{{ item.stockName }}</td>
                  <td>{{ item.suspendDate }}</td>
                  <td>{{ item.actualResumeDate ?? '—' }}</td>
                  <td>{{ item.reason ?? '—' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="empty">当日无复牌股票</p>
        </div>
      </div>
      <template #footer>
        <button class="btn btn-secondary" @click="showSuspensionModal = false">关闭</button>
        <button class="btn btn-primary" :disabled="suspensionRefreshing" @click="reloadSuspensions">
          {{ suspensionRefreshing ? '刷新中…' : '刷新停复牌数据' }}
        </button>
      </template>
    </Modal>

    <StockEditor
      v-if="editorVisible"
      :stock-id="null"
      :stock="null"
      :initial-stock-code="editorCode"
      :initial-stock-name="editorName"
      @save="handleEditorSave"
      @close="editorVisible = false"
    />
  </div>
</template>

<style scoped lang="scss">
.securities-directory-view {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  min-height: 100%;
}

.result-count {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.toolbar {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: var(--space-2);
}

.filter-field {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-shrink: 0;
}

.filter-label {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
  white-space: nowrap;
}

.search-input {
  flex: 0 0 260px;
  width: 260px;
}

.loading-hint {
  font-size: var(--font-size-xs);
  color: var(--text-tertiary);
}

.alert {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  font-size: var(--font-size-xs);

  &.alert-danger {
    color: var(--color-danger-dark);
    background-color: var(--bg-danger-subtle);
    border: 1px solid var(--color-danger);
  }

  &.alert-warning {
    color: var(--color-warning-dark, var(--text-primary));
    background-color: var(--bg-warning-subtle, var(--bg-tertiary));
    border: 1px solid var(--color-warning, var(--border-color));
  }
}

.panel {
  background-color: var(--bg-primary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  overflow: auto;
}

.table-panel {
  padding: 0;
}

.result-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--font-size-xs);

  th,
  td {
    padding: var(--space-2) var(--space-3);
    text-align: left;
    border-bottom: 1px solid var(--border-color-light);
    white-space: nowrap;
  }

  th {
    position: sticky;
    top: 0;
    z-index: 1;
    color: var(--text-secondary);
    font-weight: 500;
    background-color: var(--bg-tertiary);
  }

  tbody tr:hover {
    background-color: var(--bg-hover);
  }
}

.row-actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.code-cell {
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
}

.status-badge {
  padding: 2px var(--space-2);
  border-radius: var(--radius-pill);
  font-size: var(--font-size-xs);

  &.status-active {
    color: var(--color-success);
    background-color: var(--bg-success-subtle);
  }

  &.status-delisted {
    color: var(--text-tertiary);
    background-color: var(--bg-tertiary);
  }
}

.page-size-block {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.select-small {
  width: auto;
  padding: 0 var(--space-2);
  font-size: var(--font-size-xs);
}

.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-6) var(--space-4);
  border: 1px dashed var(--border-color-strong);
  border-radius: var(--radius-lg);
  text-align: center;

  h2 {
    margin: 0;
    font-size: var(--font-size-lg);
  }

  p {
    margin: 0;
    max-width: 480px;
    font-size: var(--font-size-xs);
    line-height: 1.6;
    color: var(--text-secondary);
  }
}

.empty {
  margin: 0;
  padding: var(--space-4);
  text-align: center;
  font-size: var(--font-size-xs);
  color: var(--text-tertiary);
}

.pagination {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.page-indicator {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.jump-block {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.jump-input {
  width: 72px;
}

.refresh-progress {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.refresh-summary {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--text-primary);
}

.refresh-detail {
  margin: 0;
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.result-success {
  color: var(--color-success);
}

.result-error {
  color: var(--color-danger);
}

.step-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.step-item {
  display: grid;
  grid-template-columns: 10px 1fr auto;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-2);
  border-radius: var(--radius-sm);
  font-size: var(--font-size-xs);
  color: var(--text-secondary);

  &.step-running {
    color: var(--text-primary);
    background-color: var(--bg-tertiary);
  }

  &.step-failed {
    color: var(--color-danger);
  }
}

.step-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background-color: var(--border-color-strong);

  .step-running & {
    background-color: var(--color-primary);
    animation: step-pulse 1s ease-in-out infinite;
  }

  .step-done & {
    background-color: var(--color-success);
  }

  .step-failed & {
    background-color: var(--color-danger);
  }
}

.step-meta {
  color: var(--text-tertiary);
  white-space: nowrap;
}

.step-error {
  grid-column: 2 / -1;
  color: var(--color-danger);
  word-break: break-all;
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

@keyframes step-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.35;
  }
}

.text-link {
  padding: 0;
  font-size: var(--font-size-xs);
  color: var(--color-primary);
  background: none;
  border: none;
  cursor: pointer;

  &:hover {
    text-decoration: underline;
  }

  &:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
    border-radius: var(--radius-sm);
  }

  &.text-link-warning {
    color: var(--color-danger-dark);
  }
}

.suspension-modal {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.suspension-meta {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-4);
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.suspension-summary {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--space-3);
}

.suspension-block {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);

  h3 {
    margin: 0;
    font-size: var(--font-size-md);
  }
}

.stat-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3);
  background-color: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
}

.stat-label {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.stat-value {
  font-size: var(--font-size-2xl);
  line-height: 1.1;

  &.stat-success {
    color: var(--color-success);
  }
}

.table-scroll {
  max-height: 280px;
  overflow: auto;
  border: 1px solid var(--border-color-light);
  border-radius: var(--radius-md);
}

.failed-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--font-size-xs);

  th,
  td {
    padding: var(--space-2);
    text-align: left;
    border-bottom: 1px solid var(--border-color-light);
    vertical-align: top;
  }

  th {
    color: var(--text-secondary);
    font-weight: 500;
    background-color: var(--bg-tertiary);
  }
}

.table-scroll .failed-table th {
  position: sticky;
  top: 0;
  z-index: 1;
}

@media (max-width: 720px) {
  .suspension-summary {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
