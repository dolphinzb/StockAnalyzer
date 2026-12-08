<script setup lang="ts">
/**
 * 行情库管理页面
 *
 * 布局：
 *   ┌──────────────────────────────────────────────┐
 *   │ 标题 + 控制状态徽章 + 更新时间 + 刷新          │
 *   ├──────────────────────────────────────────────┤
 *   │ 统计卡片：总数/待处理/运行中/成功/失败          │
 *   ├──────────────────────────────────────────────┤
 *   │ 当前任务与证券 / 最近错误                       │
 *   ├──────────────────────────────────────────────┤
 *   │ 全量回填操作区        │ 增量更新操作区          │
 *   ├──────────────────────────────────────────────┤
 *   │ 失败任务表                                     │
 *   └──────────────────────────────────────────────┘
 *
 * 约束：
 * - 首次打开显示「未开始」，不自动生成任务、不发起下载
 * - 不在页面自动触发增量更新，必须用户点击
 * - 全量回填与增量更新互斥，按钮按状态禁用
 */

import { computed, onMounted, onUnmounted, ref } from 'vue';
import type {
  MarketDataKind,
  MarketPendingTaskItem,
  MarketSyncState,
  SuspensionDataState,
} from '../../shared/types';
import Modal from '../components/Modal.vue';
import { useMarketDataSync } from '../composables/useMarketDataSync';
import { useMarketIndustrySync } from '../composables/useMarketIndustrySync';
import { resolveMarketSyncActions } from '../utils/marketSyncActions';

defineOptions({
  name: 'MarketDataView',
});

const {
  status,
  suspensionStatus,
  loading,
  actionPending,
  loadError,
  suspensionError,
  pendingTasks,
  pendingTasksLoading,
  pendingTasksError,
  loadPendingTasks,
  manualRefresh,
  startFullBackfill,
  refreshUniverse,
  runIncremental,
  retryFailed,
  refreshSuspensions,
} = useMarketDataSync();

const {
  status: industryStatus,
  error: industryError,
  busy: industryBusy,
  sync: syncIndustry,
  cancel: cancelIndustry,
  startPolling: startIndustryPolling,
  stopPolling: stopIndustryPolling,
} = useMarketIndustrySync();

const industryRunning = computed(() => industryStatus.value?.running === true);
const industryCoverage = computed(() => industryStatus.value?.coverage ?? null);
const industryFailedCount = computed(() => industryCoverage.value?.failed ?? 0);
const industryAbortedReason = computed(() => industryStatus.value?.abortedReason ?? null);
const industryProgress = computed(() => {
  const current = industryStatus.value;
  if (!current || current.total <= 0) {
    return 0;
  }
  return Math.min(100, Math.round((current.processed / current.total) * 100));
});

/** 只重试临时失败的标的：skipped 与 success 都不会被重新请求 */
function retryFailedIndustry(): void {
  void syncIndustry('missing', true);
}

/** epoch 秒 → 本地可读时间 */
function formatEpoch(value: number | null): string {
  if (!value) {
    return '—';
  }
  return formatDateTime(new Date(value * 1000).toISOString());
}

onMounted(() => {
  startIndustryPolling();
});

onUnmounted(() => {
  stopIndustryPolling();
});

const showIncrementalConfirm = ref(false);
const showSuspensionModal = ref(false);
const suspensionRefreshing = ref(false);

/** 打开弹窗时顺便刷新一次停复牌数据，但不阻塞页面状态轮询 */
async function openSuspensionModal(): Promise<void> {
  showSuspensionModal.value = true;
  await reloadSuspensions();
}

/** 弹窗内手动刷新停复牌数据 */
async function reloadSuspensions(): Promise<void> {
  if (suspensionRefreshing.value) {
    return;
  }
  suspensionRefreshing.value = true;
  try {
    await refreshSuspensions();
  } finally {
    suspensionRefreshing.value = false;
  }
}

const showPendingTasksModal = ref(false);
const pendingPage = ref(1);
const PENDING_PAGE_SIZE = 100;

const pendingTotalPages = computed(() =>
  Math.max(1, Math.ceil(pendingTasks.value.length / PENDING_PAGE_SIZE))
);
const pagedPendingTasks = computed(() => {
  const start = (pendingPage.value - 1) * PENDING_PAGE_SIZE;
  return pendingTasks.value.slice(start, start + PENDING_PAGE_SIZE);
});

/** 明细顺序由主进程确定，页面只按返回顺序渲染 */
function securityTypeLabel(value: MarketPendingTaskItem['securityType']): string {
  if (value === 'FUND') {
    return '基金';
  }
  if (value === 'STOCK') {
    return '股票';
  }
  return '—';
}

async function openPendingTasksModal(): Promise<void> {
  showPendingTasksModal.value = true;
  pendingPage.value = 1;
  await loadPendingTasks();
}

async function refreshPendingTasks(): Promise<void> {
  pendingPage.value = 1;
  await loadPendingTasks();
}

/** 确认已刷新证券池后执行增量更新 */
function confirmIncremental(): void {
  showIncrementalConfirm.value = false;
  void runIncremental();
}

/** 控制状态 → 中文标签 */
const STATE_LABELS: Record<MarketSyncState, string> = {
  idle: '未开始',
  running: '运行中',
  completed: '已完成',
  failed: '存在失败',
};

/** 数据类型 → 中文标签 */
const KIND_LABELS: Record<MarketDataKind, string> = {
  active_codes: '在市证券名录',
  delisted_codes: '退市证券清单',
  calendar: '交易日历',
  raw_daily: '原始日线',
  qfq_daily: '前复权日线',
  hfq_daily: '后复权日线',
};

const state = computed<MarketSyncState>(() => status.value?.state ?? 'idle');
const isRunning = computed(() => state.value === 'running');
const busy = computed(() => isRunning.value || actionPending.value !== null);

const syncActions = computed(() => resolveMarketSyncActions(status.value, busy.value));
const isInterruptedIncremental = computed(() => syncActions.value.isInterruptedIncremental);
const canRunIncremental = computed(() => syncActions.value.canRunIncremental);
const canStartFullBackfill = computed(() => syncActions.value.canStartFullBackfill);
const canRefreshUniverse = computed(() => !busy.value);
const incrementalButtonLabel = computed(() => syncActions.value.incrementalButtonLabel);
const fullBackfillButtonLabel = computed(() => syncActions.value.fullBackfillButtonLabel);
const actionHint = computed(() => syncActions.value.hint);
const actionHintKind = computed(() => syncActions.value.hintKind);

const canRetry = computed(() => !busy.value && (status.value?.failed ?? 0) > 0);

const failedTasks = computed(() => status.value?.failedTasks ?? []);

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

/** 失败任务的下次重试时间 */
function nextRetryText(value: string | null): string {
  if (!value) {
    return '—';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.getTime() <= Date.now()) {
    return '已到期';
  }
  return formatDateTime(value);
}

/** 任务键 → 可读文本（`600519:raw_daily` → `600519 · 原始日线`） */
function taskLabel(taskKey: string | null): string {
  if (!taskKey) {
    return '—';
  }
  const [code, kind] = taskKey.split(':');
  const label = KIND_LABELS[kind as MarketDataKind] ?? kind ?? '';
  return code === '__MARKET__' ? `市场级 · ${label}` : `${code} · ${label}`;
}

/** 控制状态徽章样式 */
const stateClass = computed(() => `state-${state.value}`);

/** 停复牌数据状态标签 */
const SUSPENSION_STATE_LABELS: Record<SuspensionDataState, string> = {
  ok: '已同步',
  stale: '已过期',
  unavailable: '不可用',
};

const suspensionState = computed<SuspensionDataState>(
  () => suspensionStatus.value?.dataState ?? status.value?.suspensionDataState ?? 'unavailable'
);

const suspensionUpdatedAt = computed(
  () => suspensionStatus.value?.updatedAt ?? status.value?.suspensionDataUpdatedAt ?? null
);

const hasSuspensionCovered = computed(
  () => (status.value?.suspensionCoveredTaskCount ?? 0) > 0
);
</script>

<template>
  <div class="page market-data-view">
    <header class="page-header">
      <div class="title-block">
        <h1 class="page-title">行情库</h1>
        <span class="state-badge" :class="stateClass">{{ STATE_LABELS[state] }}</span>
        <span v-if="status?.mode" class="mode-tag">
          {{ status.mode === 'full' ? '全量回填' : status.mode === 'universe' ? '刷新证券池' : '增量更新' }}
        </span>
      </div>
      <div class="header-actions">
        <span class="updated-at">更新时间：{{ formatDateTime(status?.updatedAt ?? null) }}</span>
        <button class="btn btn-secondary" :disabled="loading" @click="manualRefresh">
          {{ loading ? '刷新中…' : '刷新状态' }}
        </button>
      </div>
    </header>

    <p v-if="loadError" class="alert alert-danger">{{ loadError }}</p>
    <p v-if="suspensionError" class="alert alert-warning">
      停复牌数据刷新失败：{{ suspensionError }}
    </p>

    <section class="stat-grid">
      <div class="stat-card">
        <span class="stat-label">任务总数</span>
        <strong class="stat-value">{{ status?.total ?? 0 }}</strong>
      </div>
      <div class="stat-card">
        <span class="stat-label">待处理</span>
        <strong class="stat-value">{{ status?.pending ?? 0 }}</strong>
      </div>
      <div class="stat-card">
        <span class="stat-label">运行中</span>
        <strong class="stat-value">{{ status?.running ?? 0 }}</strong>
      </div>
      <div class="stat-card">
        <span class="stat-label">成功</span>
        <strong class="stat-value stat-success">{{ status?.success ?? 0 }}</strong>
      </div>
      <div class="stat-card">
        <span class="stat-label">失败</span>
        <strong class="stat-value stat-danger">{{ status?.failed ?? 0 }}</strong>
      </div>
    </section>

    <section class="panel">
      <div class="panel-row">
        <span class="row-label">当前证券</span>
        <span class="row-value">
          <template v-if="status?.currentStockCode">
            {{ status.currentStockCode }}
            <span class="muted">{{ status.currentStockName ?? '' }}</span>
          </template>
          <span v-else class="muted">—</span>
        </span>
      </div>
      <div class="panel-row">
        <span class="row-label">当前任务</span>
        <span class="row-value">{{ taskLabel(status?.currentTaskKey ?? null) }}</span>
      </div>
      <div class="panel-row">
        <span class="row-label">最近错误</span>
        <span class="row-value error-text">{{ status?.lastError ?? '—' }}</span>
      </div>
    </section>

    <section class="action-grid">
      <div class="action-card">
        <h2>全量回填</h2>
        <p class="action-desc">
          覆盖沪深北 A 股 + 场内基金（含退市股票），从 1990 年起每只证券拉取一次原始日线，
          并在本地推导前复权与后复权因子。任务按证券持久化，可随时中断并在下次继续。
        </p>
        <div class="action-buttons">
          <button
            class="btn btn-primary"
            :disabled="!canStartFullBackfill"
            @click="startFullBackfill"
          >
            {{ fullBackfillButtonLabel }}
          </button>
          <button class="btn btn-secondary" :disabled="!canRefreshUniverse" @click="refreshUniverse">
            刷新证券池
          </button>
          <button class="btn btn-secondary" :disabled="!canRetry" @click="retryFailed">
            重试失败
          </button>
        </div>
        <p v-if="isRunning" class="hint">同步运行中，按钮已禁用；可关闭页面，任务状态会持久化。</p>
      </div>

      <div class="action-card">
        <div class="action-card-header">
          <h2>增量更新</h2>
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
        </div>
        <dl class="incremental-info">
          <div>
            <dt>真实最早缺失日期</dt>
            <dd>{{ status?.earliestMissingDate ?? '—' }}</dd>
          </div>
          <div>
            <dt>最新交易日</dt>
            <dd>{{ status?.latestTradeDate ?? '—' }}</dd>
          </div>
          <div>
            <dt>真实待补任务数</dt>
            <dd>
              <button
                v-if="(status?.incrementalTaskCount ?? 0) > 0"
                type="button"
                class="task-count-link"
                title="查看真实待补任务明细"
                @click="openPendingTasksModal"
              >
                {{ status?.incrementalTaskCount }}
              </button>
              <span v-else>0</span>
            </dd>
          </div>
          <div>
            <dt>停牌覆盖任务数</dt>
            <dd>{{ status?.suspensionCoveredTaskCount ?? 0 }}</dd>
          </div>
          <div>
            <dt>停牌覆盖最早断点</dt>
            <dd>{{ status?.suspensionCoveredEarliestDate ?? '—' }}</dd>
          </div>
        </dl>
        <div class="action-buttons">
          <button
            class="btn btn-primary"
            :disabled="!canRunIncremental"
            @click="showIncrementalConfirm = true"
          >
            {{ incrementalButtonLabel }}
          </button>
        </div>
        <p
          v-if="actionHint"
          class="hint"
          :class="{ 'hint-success': actionHintKind === 'success' }"
        >
          {{ actionHint }}
        </p>
        <p v-if="hasSuspensionCovered" class="hint">
          停牌覆盖任务不计入真实缺口；停牌股复牌后会重新纳入待补。
        </p>
      </div>
    </section>

    <section class="panel industry-panel">
      <div class="panel-header">
        <h2>行业数据</h2>
        <span class="muted">用于「同行业标的优先」等分析场景；只保存当前行业分类，不含历史归属</span>
      </div>

      <p v-if="industryError" class="alert alert-danger">{{ industryError }}</p>
      <p v-if="industryAbortedReason" class="alert alert-warning">
        {{ industryAbortedReason }}；已被限流时请稍后再试，频繁重试会延长限制时间。
      </p>

      <div class="industry-actions">
        <button
          v-if="industryFailedCount > 0"
          class="btn btn-secondary"
          :disabled="industryBusy || busy"
          @click="retryFailedIndustry"
        >
          重试失败（{{ industryFailedCount }}）
        </button>
        <button v-if="industryRunning" class="btn btn-secondary" @click="cancelIndustry">取消</button>
      </div>

      <p v-if="industryRunning" class="hint">行业同步进行中，可关闭页面，断点会保留。</p>
      <p v-else class="hint">
        缺失的行业会在每次「刷新证券池」后自动补齐，无需单独操作。
      </p>

      <div v-if="industryRunning" class="industry-progress">
        <div class="industry-progress-track">
          <div class="industry-progress-bar" :style="{ width: `${industryProgress}%` }"></div>
        </div>
        <span class="industry-progress-text">
          已处理 {{ industryStatus?.processed ?? 0 }} / {{ industryStatus?.total ?? 0 }}（{{ industryProgress }}%）
        </span>
      </div>

      <dl class="incremental-info">
        <div><dt>个股总数</dt><dd>{{ industryCoverage?.total ?? 0 }}</dd></div>
        <div><dt>已同步</dt><dd>{{ industryCoverage?.success ?? 0 }}</dd></div>
        <div><dt>失败</dt><dd>{{ industryCoverage?.failed ?? 0 }}</dd></div>
        <div><dt>跳过</dt><dd>{{ industryCoverage?.skipped ?? 0 }}</dd></div>
        <div><dt>缺失</dt><dd>{{ industryCoverage?.missing ?? 0 }}</dd></div>
        <div><dt>上次同步</dt><dd>{{ formatEpoch(industryCoverage?.lastSyncedAt ?? null) }}</dd></div>
      </dl>

      <p v-if="(industryCoverage?.staleCount ?? 0) > 0" class="hint">
        有 {{ industryCoverage?.staleCount }} 只标的的行业超过 180 天未更新，建议执行「补齐缺失」。
      </p>
      <p class="hint">场内基金不参与行业同步；跳过的个股多为退市股，接口未提供行业分类，属预期结果。</p>
    </section>

    <section class="panel">
      <div class="panel-header">
        <h2>失败任务</h2>
        <span class="muted">最多展示最近 50 条；「重试失败」只重置失败任务，不影响已完成数据。</span>
      </div>
      <table v-if="failedTasks.length > 0" class="failed-table">
        <thead>
          <tr>
            <th>股票代码</th>
            <th>名称</th>
            <th>任务类型</th>
            <th>重试次数</th>
            <th>最近错误</th>
            <th>下次重试</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="task in failedTasks" :key="task.taskKey">
            <td>{{ task.stockCode ?? '—' }}</td>
            <td>{{ task.stockName ?? '—' }}</td>
            <td>{{ KIND_LABELS[task.dataKind] ?? task.dataKind }}</td>
            <td>{{ task.retryCount }}</td>
            <td class="error-text">{{ task.lastError ?? '—' }}</td>
            <td>{{ nextRetryText(task.nextRetryAt) }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else class="empty">暂无失败任务</p>
    </section>

    <Modal
      v-model="showIncrementalConfirm"
      :title="isInterruptedIncremental ? '继续增量更新前确认' : '增量更新前确认'"
      :close-on-overlay-click="true"
    >
      <p v-if="isInterruptedIncremental">上次增量未完成，确认后会从各证券断点继续执行。</p>
      <p>执行增量更新前，请先点击“刷新证券池”以纳入当天新上市证券。</p>
      <p class="muted">若尚未刷新，新上市证券可能没有日线任务，导致本次增量漏数据。</p>
      <template #footer>
        <button class="btn btn-secondary" @click="showIncrementalConfirm = false">尚未刷新</button>
        <button class="btn btn-primary" @click="confirmIncremental">我已刷新</button>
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
          <span>数据日期：{{ suspensionStatus?.latestTradeDate ?? status?.latestTradeDate ?? '—' }}</span>
          <span>数据状态：{{ SUSPENSION_STATE_LABELS[suspensionState] }}</span>
          <span>最近同步：{{ formatDateTime(suspensionUpdatedAt) }}</span>
        </div>

        <p v-if="suspensionError" class="alert alert-warning">
          停复牌数据刷新失败：{{ suspensionError }}
        </p>
        <p v-if="suspensionState !== 'ok'" class="alert alert-warning">
          停复牌数据{{ SUSPENSION_STATE_LABELS[suspensionState] }}，当前缺失统计已回退到保守口径，停牌股可能暂时计入真实缺口。
        </p>

        <div class="suspension-summary">
          <div class="stat-card">
            <span class="stat-label">当日停牌</span>
            <strong class="stat-value">{{ suspensionStatus?.suspendedCount ?? status?.suspendedCount ?? 0 }}</strong>
          </div>
          <div class="stat-card">
            <span class="stat-label">当日新增停牌</span>
            <strong class="stat-value">{{ suspensionStatus?.newlySuspendedCount ?? status?.newlySuspendedCount ?? 0 }}</strong>
          </div>
          <div class="stat-card">
            <span class="stat-label">当日复牌</span>
            <strong class="stat-value stat-success">{{ suspensionStatus?.resumedCount ?? status?.resumedCount ?? 0 }}</strong>
          </div>
          <div class="stat-card">
            <span class="stat-label">停牌覆盖任务</span>
            <strong class="stat-value">{{ status?.suspensionCoveredTaskCount ?? 0 }}</strong>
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

    <Modal
      v-model="showPendingTasksModal"
      title="真实待补任务明细"
      width="90%"
      max-width="920px"
      :close-on-overlay-click="true"
    >
      <div class="pending-tasks-modal">
        <div class="suspension-meta">
          <span>待补任务：{{ pendingTasks.length }}</span>
          <span>最新交易日：{{ status?.latestTradeDate ?? '—' }}</span>
          <span>最早缺失日期：{{ status?.earliestMissingDate ?? '—' }}</span>
        </div>

        <p v-if="pendingTasksError" class="alert alert-danger">
          明细查询失败：{{ pendingTasksError }}
        </p>
        <p v-if="pendingTasksLoading" class="empty">正在加载待补任务…</p>
        <template v-else-if="pendingTasks.length > 0">
          <div class="table-scroll pending-tasks-scroll">
            <table class="failed-table">
              <thead>
                <tr>
                  <th>代码</th>
                  <th>名称</th>
                  <th>类型</th>
                  <th>最后一次成功日期</th>
                  <th>缺失起始日</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="task in pagedPendingTasks" :key="task.taskKey">
                  <td>{{ task.stockCode }}</td>
                  <td>{{ task.stockName ?? '—' }}</td>
                  <td>{{ securityTypeLabel(task.securityType) }}</td>
                  <td>{{ task.lastSuccessDate ?? '—' }}</td>
                  <td>{{ task.firstMissingDate ?? '—' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-if="pendingTotalPages > 1" class="task-pager">
            <button
              class="btn btn-secondary btn-sm"
              :disabled="pendingPage <= 1"
              @click="pendingPage -= 1"
            >
              上一页
            </button>
            <span class="page-indicator">
              第 {{ pendingPage }} / {{ pendingTotalPages }} 页（每页 100 条）
            </span>
            <button
              class="btn btn-secondary btn-sm"
              :disabled="pendingPage >= pendingTotalPages"
              @click="pendingPage += 1"
            >
              下一页
            </button>
          </div>
        </template>
        <p v-else-if="!pendingTasksError" class="empty">当前没有真实待补任务</p>
      </div>
      <template #footer>
        <button class="btn btn-secondary" @click="showPendingTasksModal = false">关闭</button>
        <button class="btn btn-primary" :disabled="pendingTasksLoading" @click="refreshPendingTasks">
          {{ pendingTasksLoading ? '刷新中…' : '刷新列表' }}
        </button>
      </template>
    </Modal>
  </div>
</template>

<style scoped lang="scss">
.market-data-view {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  min-height: 100%;
}

.title-block {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.state-badge {
  padding: 2px var(--space-2);
  border-radius: var(--radius-pill);
  font-size: var(--font-size-xs);
  border: 1px solid transparent;

  &.state-idle {
    color: var(--text-secondary);
    background-color: var(--bg-tertiary);
    border-color: var(--border-color);
  }

  &.state-running {
    color: var(--color-primary-dark);
    background-color: var(--bg-info-subtle);
    border-color: var(--color-primary);
  }

  &.state-completed {
    color: var(--color-success);
    background-color: var(--bg-success-subtle);
    border-color: var(--color-success);
  }

  &.state-failed {
    color: var(--color-danger-dark);
    background-color: var(--bg-danger-subtle);
    border-color: var(--color-danger);
  }
}

.mode-tag {
  padding: 2px var(--space-2);
  border-radius: var(--radius-pill);
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
  background-color: var(--bg-tertiary);
}

.header-actions {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.updated-at {
  font-size: var(--font-size-xs);
  color: var(--text-tertiary);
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

  &.alert-warning {
    color: var(--color-warning-dark, var(--text-primary));
    background-color: var(--bg-warning-subtle, var(--bg-tertiary));
    border: 1px solid var(--color-warning, var(--border-color));
  }
}

.stat-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: var(--space-3);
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

  &.stat-danger {
    color: var(--color-danger);
  }
}

.panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-4);
  background-color: var(--bg-primary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
}

.panel-header {
  display: flex;
  align-items: baseline;
  gap: var(--space-3);

  h2 {
    margin: 0;
    font-size: var(--font-size-lg);
  }
}

.panel-row {
  display: grid;
  grid-template-columns: 96px minmax(0, 1fr);
  gap: var(--space-3);
  align-items: baseline;
}

.row-label {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.row-value {
  font-size: var(--font-size-sm);
  word-break: break-all;
}

.muted {
  color: var(--text-tertiary);
  font-size: var(--font-size-xs);
}

.error-text {
  color: var(--color-danger-dark);
  word-break: break-all;
}

.action-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-3);
}

.action-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  background-color: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);

  h2 {
    margin: 0;
    font-size: var(--font-size-lg);
  }
}

.action-card-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-3);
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

.task-count-link {
  padding: 0;
  font: inherit;
  font-variant-numeric: tabular-nums;
  color: var(--color-primary);
  background: none;
  border: none;
  cursor: pointer;
  text-decoration: underline dotted;

  &:hover {
    text-decoration: underline;
  }

  &:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
    border-radius: var(--radius-sm);
  }
}

.action-desc {
  margin: 0;
  font-size: var(--font-size-xs);
  line-height: 1.6;
  color: var(--text-secondary);
}

.action-buttons {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.incremental-info {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: var(--space-2);
  margin: 0;

  div {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  dt {
    font-size: var(--font-size-xs);
    color: var(--text-secondary);
  }

  dd {
    margin: 0;
    font-size: var(--font-size-md);
  }
}

.hint {
  margin: 0;
  font-size: var(--font-size-xs);
  color: var(--text-secondary);

  &.hint-success {
    color: var(--color-success);
  }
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

.empty {
  margin: 0;
  padding: var(--space-3) 0;
  font-size: var(--font-size-xs);
  color: var(--text-tertiary);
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
  grid-template-columns: repeat(4, minmax(0, 1fr));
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

.table-scroll {
  max-height: 280px;
  overflow: auto;
  border: 1px solid var(--border-color-light);
  border-radius: var(--radius-md);
}

.table-scroll .failed-table th {
  position: sticky;
  top: 0;
  z-index: 1;
}

.pending-tasks-modal {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.pending-tasks-scroll {
  max-height: 60vh;
}

.task-pager {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
}

.page-indicator {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

@media (max-width: 1100px) {
  .stat-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  .action-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .suspension-summary {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 720px) {
  .stat-grid,
  .suspension-summary {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.industry-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
}

.mode-field {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--font-size-sm);
  color: var(--text-secondary);

  select {
    padding: var(--space-1) var(--space-2);
    border: 1px solid var(--border-color);
    border-radius: var(--radius-sm);
    background: var(--bg-surface);
    color: var(--text-primary);
    font-size: var(--font-size-sm);
  }
}

.industry-progress {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin-bottom: var(--space-3);
}

.industry-progress-track {
  height: 6px;
  border-radius: var(--radius-sm);
  background: var(--border-color-light);
  overflow: hidden;
}

.industry-progress-bar {
  height: 100%;
  background: var(--color-primary);
  transition: width 0.3s ease;
}

.industry-progress-text {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

@media (max-width: 720px) {
  .industry-actions {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
