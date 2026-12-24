<script setup lang="ts">
/**
 * 形态相似页
 *
 * 交互链路：
 *   选标的（market:securities:list）→ 拉取前复权日线（klineAPI）→ 参数区 → 开始检索
 *   → analysis:pattern-similarity:run（主进程全市场/本股扫描）
 *   → 命中列表 → 点击命中加载片段预览 + 扇形图 + 统计表
 *
 * 文案口径分两套、互不混用：
 * - 历史相似样本区块：一律使用「相似历史片段后续行情分布」，不出现「预测概率 / 上涨概率 / 预测区间」
 * - 模型预测区块：标注「模型基于历史形态特征训练的 10 日收益分位与上涨占比」，描述性统计、非投资建议
 */
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue';
import KlineChartPanel from '../components/KlineChartPanel.vue';
import SimilarityFanChart from '../components/SimilarityFanChart.vue';
import type { ChartZone } from '../composables/useKlineChart';
import {
  SIMILARITY_HORIZON_OPTIONS,
  SIMILARITY_WINDOW_OPTIONS,
  usePatternSimilarityStore,
} from '../stores/patternSimilarity';
import type {
  ForwardReturnSummary,
  KlineData,
  MarketDataAPI,
  MarketKlineBar,
  SecuritiesDirectoryItem,
  SimilarityHit,
} from '../../shared/types';
import type { ForecastResult } from '../../shared/analysis/forecastTypes';

defineOptions({
  name: 'PatternSimilarityView',
});

declare global {
  interface Window {
    marketDataAPI?: MarketDataAPI;
  }
}

const store = usePatternSimilarityStore();

// ----------------- 区块折叠状态（九个区块） -----------------
type SectionKey = 'current' | 'forecast' | 'stats' | 'fan' | 'hits' | 'preview' | 'industry' | 'conditions' | 'notes';

/** 默认展开：当前形态、10 日收益预测、周期统计、相似历史片段后续行情分布 */
const DEFAULT_SECTION_OPEN: Readonly<Record<SectionKey, boolean>> = {
  current: true,
  forecast: true,
  stats: true,
  fan: true,
  hits: false,
  preview: false,
  industry: false,
  conditions: false,
  notes: false,
};

const sectionOpen = reactive<Record<SectionKey, boolean>>({ ...DEFAULT_SECTION_OPEN });

function resetSections(): void {
  Object.assign(sectionOpen, DEFAULT_SECTION_OPEN);
}

// ----------------- 标的搜索 -----------------
const keywordInput = ref('');
const candidates = ref<SecuritiesDirectoryItem[]>([]);
const showCandidates = ref(false);
const selected = ref<SecuritiesDirectoryItem | null>(null);
const debounceTimer = ref<ReturnType<typeof setTimeout> | null>(null);
let searchSeq = 0;

// ----------------- K 线 -----------------
const currentKlines = ref<KlineData[]>([]);
const currentLoading = ref(false);
const currentError = ref<string | null>(null);
const previewKlines = ref<KlineData[]>([]);
const previewLoading = ref(false);
const previewError = ref<string | null>(null);
type KlinePanelHandle = { scrollToIndex: (index: number) => void; drawChart: () => void };
const previewPanel = ref<KlinePanelHandle | null>(null);
const currentPanel = ref<KlinePanelHandle | null>(null);

/** 区块折叠：以浏览器原生 toggle 的 open 为准回写状态，展开时重绘图表 */
async function onSectionToggle(key: SectionKey, event: Event): Promise<void> {
  const open = (event.target as HTMLDetailsElement).open;
  sectionOpen[key] = open;
  if (!open) return;
  if (key !== 'current' && key !== 'preview') return;
  await nextTick();
  (key === 'current' ? currentPanel : previewPanel).value?.drawChart();
  // 预览区在折叠状态下宽度为 0，展开后需要重新定位到命中片段；
  // 数据加载完成时若区块仍折叠，也会在这里补一次定位。
  if (key === 'preview') {
    const hit = store.selectedHit;
    const index = hit
      ? previewKlines.value.findIndex(kline => kline.tradeDate === hit.startDate)
      : -1;
    if (index >= 0) {
      previewPanel.value?.scrollToIndex(index);
    }
  }
}

/** 命中片段高亮配色：形态窗口 / 后续区间 */
const ZONE_STYLE = {
  window: { fill: 'rgba(59, 130, 246, 0.16)', stroke: 'rgba(59, 130, 246, 0.55)' },
  forward: { fill: 'rgba(234, 88, 12, 0.10)', stroke: 'rgba(234, 88, 12, 0.45)' },
};

function toKlineData(bars: MarketKlineBar[], stockCode: string): KlineData[] {
  return bars.map((bar, index) => ({
    id: index + 1,
    stockCode,
    tradeDate: bar.tradeDate,
    adjustType: 'qfq',
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    amount: bar.amount,
    amplitude: bar.amplitude,
    changePercent: bar.changePercent,
    changeAmount: bar.changeAmount,
    turnoverRate: bar.turnoverRate,
    createdAt: '',
    updatedAt: '',
  }));
}

async function loadCurrentKlines(code: string): Promise<void> {
  currentLoading.value = true;
  currentError.value = null;
  try {
    const bars = await window.klineAPI.getChartData(code, 'qfq', 'd');
    currentKlines.value = toKlineData(bars, code);
  } catch (caught) {
    currentKlines.value = [];
    currentError.value = caught instanceof Error ? caught.message : String(caught);
  } finally {
    currentLoading.value = false;
  }
}

function indexOfDate(klines: KlineData[], date: string): number {
  return klines.findIndex(kline => kline.tradeDate === date);
}

// ----------------- 搜索与选股 -----------------
function onKeywordInput(event: Event): void {
  const value = (event.target as HTMLInputElement).value;
  keywordInput.value = value;
  if (debounceTimer.value !== null) {
    clearTimeout(debounceTimer.value);
  }
  debounceTimer.value = setTimeout(() => {
    debounceTimer.value = null;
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
    const result = await api.listSecurities({ keyword, status: 'all', page: 1, pageSize: 20 });
    if (seq !== searchSeq) return;
    candidates.value = result.items;
    showCandidates.value = result.items.length > 0;
  } catch {
    if (seq !== searchSeq) return;
    candidates.value = [];
    showCandidates.value = false;
  }
}

async function selectSecurity(item: SecuritiesDirectoryItem): Promise<void> {
  selected.value = item;
  keywordInput.value = `${item.name}（${item.code}）`;
  showCandidates.value = false;
  candidates.value = [];
  store.selectHit(null);
  previewKlines.value = [];
  await loadCurrentKlines(item.code);
}

async function ensureSelected(): Promise<SecuritiesDirectoryItem | null> {
  if (selected.value) {
    return selected.value;
  }
  // 未选择时按输入框内容解析第一只，避免用户直接点检索无反应
  const keyword = keywordInput.value.trim();
  if (keyword === '') {
    return null;
  }
  const api = window.marketDataAPI;
  if (!api) {
    return null;
  }
  try {
    const result = await api.listSecurities({ keyword, status: 'all', page: 1, pageSize: 1 });
    const item = result.items[0] ?? null;
    if (item) {
      await selectSecurity(item);
    }
    return item;
  } catch {
    return null;
  }
}

// ----------------- 检索 -----------------
async function handleRun(): Promise<void> {
  const security = await ensureSelected();
  if (!security) {
    store.error = '请先选择一只标的';
    return;
  }
  await store.run(security.code);
  resetSections();
}

async function handleCancel(): Promise<void> {
  await store.cancel();
}

// ----------------- 图表高亮与扇形图 -----------------
const currentWindowIndex = computed(() => {
  const result = store.result;
  if (!result || currentKlines.value.length === 0) return -1;
  return indexOfDate(currentKlines.value, result.current.endDate);
});

const currentZones = computed<ChartZone[]>(() => {
  const result = store.result;
  const endIndex = currentWindowIndex.value;
  if (!result || endIndex < 0) return [];
  const startIndex = Math.max(0, endIndex - result.request.windowLength + 1);
  return [{ startIndex, endIndex, ...ZONE_STYLE.window }];
});

/** 当前标的形态之后已走出的实际累计收益（与 horizons 对齐） */
const actualReturns = computed<Array<number | null>>(() => {
  const result = store.result;
  const endIndex = currentWindowIndex.value;
  if (!result || endIndex < 0) {
    return [];
  }
  const base = currentKlines.value[endIndex]?.close;
  if (base === null || base === undefined || base <= 0) {
    return result.request.horizons.map(() => null);
  }
  return result.request.horizons.map(horizon => {
    const bar = currentKlines.value[endIndex + horizon];
    if (!bar || bar.close === null) return null;
    return bar.close / base - 1;
  });
});

const previewWindowIndex = computed(() => {
  const hit = store.selectedHit;
  if (!hit) return -1;
  return indexOfDate(previewKlines.value, hit.startDate);
});

const previewForwardEnd = computed(() => {
  const hit = store.selectedHit;
  const result = store.result;
  if (!hit || !result || previewWindowIndex.value < 0) return -1;
  const maxHorizon = Math.max(...result.request.horizons);
  return Math.min(previewKlines.value.length - 1, previewWindowIndex.value + result.request.windowLength - 1 + maxHorizon);
});

const previewZones = computed<ChartZone[]>(() => {
  const hit = store.selectedHit;
  const start = previewWindowIndex.value;
  if (!hit || start < 0) return [];
  const windowEnd = Math.min(previewKlines.value.length - 1, start + (store.result?.request.windowLength ?? 20) - 1);
  const zones: ChartZone[] = [{ startIndex: start, endIndex: windowEnd, ...ZONE_STYLE.window }];
  if (previewForwardEnd.value > windowEnd) {
    zones.push({ startIndex: windowEnd + 1, endIndex: previewForwardEnd.value, ...ZONE_STYLE.forward });
  }
  return zones;
});

/** 切换命中：加载该标的日线并定位到片段起点 */
/** 从命中列表点击：展开预览并加载该片段 */
function onHitClick(hit: SimilarityHit): void {
  sectionOpen.preview = true;
  void loadPreview(hit);
}

async function loadPreview(hit: SimilarityHit | null): Promise<void> {
  store.selectHit(hit);
  previewError.value = null;
  if (!hit) {
    previewKlines.value = [];
    return;
  }
  previewLoading.value = true;
  try {
    const bars = await window.klineAPI.getChartData(hit.stockCode, 'qfq', 'd');
    previewKlines.value = toKlineData(bars, hit.stockCode);
    // 定位交给 KlineChartPanel 在 setData 之后执行：
    // 这里直接 scrollToIndex 可能早于图表应用新数据，随后被 setData 重置到最新行情
  } catch (caught) {
    previewKlines.value = [];
    previewError.value = caught instanceof Error ? caught.message : String(caught);
  } finally {
    previewLoading.value = false;
  }
}

watch(
  () => store.result,
  () => {
    if (store.result) {
      previewKlines.value = [];
      void loadPreview(store.result.hits[0] ?? null);
      void nextTick().then(() => {
        const start = currentWindowIndex.value;
        if (start >= 0) {
          currentPanel.value?.scrollToIndex(start);
        }
      });
    }
  }
);

// ----------------- 展示辅助 -----------------
function formatPercent(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(digits)}%`;
}

function setIndustryLevel(event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  store.setParams({ industryMatchLevel: value === 'full' ? 'full' : 'primary' });
}

function setTopK(event: Event): void {
  const value = Number((event.target as HTMLSelectElement).value);
  store.setParams({ topK: Number.isFinite(value) && value > 0 ? value : 0 });
}

const aggregateRows = computed<ForwardReturnSummary[]>(() => store.result?.aggregate ?? []);
const comparisonRows = computed(() =>
  (store.result?.comparison ?? []).filter(row => row.bucket === 'overall')
);
const baselineAvailable = computed(() => store.result?.baseline.available === true);
const forecast = computed<ForecastResult | null>(() => store.result?.forecast ?? null);
const forecastPrediction = computed(() => forecast.value?.prediction ?? null);

/** 预测区块标题行副标题摘要（折叠时也可见） */
const forecastSubtitle = computed(() => {
  const f = forecast.value;
  if (!f) return '';
  if (!f.available || !f.prediction) {
    return `预测不可用${f.unavailable?.reason ? `：${f.unavailable.reason}` : ''}`;
  }
  const p = f.prediction;
  const wr = p.winRate === null ? '胜率不可用（模型内部不一致）' : `上涨占比 ${formatPercent(p.winRate)}`;
  const delta = formatWinRateDelta(p.winRateDelta);
  return `10 日中位数 ${formatPercent(p.median)} · ${wr} · 胜率差 ${delta} · 模型 ${f.modelVersion ?? '—'}`;
});

/** 基线在各周期上的胜率（基线不可用时为 null） */
function baselineWinRate(horizon: number): number | null {
  const stat = store.result?.baseline.overall.find(item => item.horizon === horizon);
  return stat?.winRate ?? null;
}

/** 命中胜率 − 基线胜率（百分点差，0.07 表示高 7 个百分点） */
function winRateDelta(horizon: number): number | null {
  return comparisonRows.value.find(item => item.horizon === horizon)?.winRateDelta ?? null;
}

/** Wilson 95% 区间展示为 44.0%~60.0% */
function formatInterval(lower: number | null, upper: number | null): string {
  if (lower === null || upper === null || !Number.isFinite(lower) || !Number.isFinite(upper)) {
    return '—';
  }
  return `${(lower * 100).toFixed(1)}%~${(upper * 100).toFixed(1)}%`;
}

/** 胜率差按"百分点"展示，避免与收益百分比混淆 */
function formatWinRateDelta(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const points = value * 100;
  return `${points > 0 ? '+' : ''}${points.toFixed(1)} pp`;
}

const dimensionLabels: Record<string, string> = {
  trend: '前置趋势',
  volatility: '波动率',
  volume: '量能',
  marketRegime: '市场环境',
};

const bucketLabels: Record<string, string> = {
  up: '上行',
  down: '下行',
  flat: '横盘',
  low: '低波动',
  mid: '中波动',
  high: '高波动',
  shrink: '缩量',
  normal: '平量',
  expand: '放量',
  strong: '强市',
  weak: '弱市',
};

const conditionGroups = computed(() => {
  const groups = store.result?.byCondition ?? [];
  const dimensions = ['trend', 'volatility', 'volume', 'marketRegime'] as const;
  return dimensions.map(dimension => ({
    dimension,
    label: dimensionLabels[dimension],
    buckets: groups.filter(group => group.dimension === dimension),
  }));
});

const progressPercent = computed(() => store.progress?.percent ?? 0);
const diagnostics = computed(() => store.result?.diagnostics ?? null);

onBeforeUnmount(() => {
  if (debounceTimer.value !== null) {
    clearTimeout(debounceTimer.value);
    debounceTimer.value = null;
  }
  store.dispose();
});
</script>

<template>
  <div class="page pattern-similarity-view">
    <header class="page-header">
      <div class="title-block">
        <h1 class="page-title">形态相似</h1>
        <span class="page-subtitle">在当前走势的历史片段中检索相似形态，查看其后续行情分布</span>
      </div>
      <div class="header-actions">
        <span v-if="selected" class="selected-security">{{ selected.name }}（{{ selected.code }}）</span>
      </div>
    </header>

    <!-- 参数区 -->
    <section class="toolbar panel">
      <div class="search-block">
        <label class="filter-field">
          <span class="filter-label">标的</span>
          <input
            class="input filter-keyword"
            type="search"
            placeholder="代码或名称，如 600519 / 白酒"
            :value="keywordInput"
            @input="onKeywordInput"
            @keydown.esc="showCandidates = false"
          />
        </label>
        <div v-if="showCandidates && candidates.length" class="candidate-list">
          <button
            v-for="item in candidates"
            :key="item.code"
            class="candidate-item"
            @click="selectSecurity(item)"
          >
            <span class="candidate-code">{{ item.code }}</span>
            <span>{{ item.name }}</span>
            <span class="candidate-exchange">{{ item.exchange }}</span>
          </button>
        </div>
      </div>

      <div class="param-row">
        <span class="param-label">窗口</span>
        <button
          v-for="option in SIMILARITY_WINDOW_OPTIONS"
          :key="option"
          class="btn btn-sm"
          :class="store.params.windowLength === option ? 'btn-primary' : 'btn-secondary'"
          @click="store.setParams({ windowLength: option })"
        >
          {{ option }} 根
        </button>
      </div>

      <div class="param-row">
        <span class="param-label">范围</span>
        <button
          class="btn btn-sm"
          :class="store.params.scope === 'market' ? 'btn-primary' : 'btn-secondary'"
          @click="store.setParams({ scope: 'market' })"
        >
          全市场
        </button>
        <button
          class="btn btn-sm"
          :class="store.params.scope === 'stock' ? 'btn-primary' : 'btn-secondary'"
          @click="store.setParams({ scope: 'stock' })"
        >
          本股历史
        </button>
      </div>

      <label class="param-row">
        <span class="param-label">形状门槛</span>
        <input
          class="input input-number"
          type="number"
          min="0"
          max="1"
          step="0.05"
          :value="store.params.minShapeSimilarity"
          @input="store.setParams({ minShapeSimilarity: Number(($event.target as HTMLInputElement).value) })"
        />
      </label>

      <label class="param-row">
        <span class="param-label">返回条数</span>
        <select class="input select" :value="store.params.topK" @change="setTopK">
          <option :value="0">全部（不截断）</option>
          <option :value="100">截断到 100</option>
          <option :value="500">截断到 500</option>
          <option :value="1000">截断到 1000</option>
        </select>
      </label>

      <div class="param-row">
        <span class="param-label">周期</span>
        <button
          v-for="horizon in SIMILARITY_HORIZON_OPTIONS"
          :key="horizon"
          class="btn btn-sm"
          :class="store.params.horizons.includes(horizon) ? 'btn-primary' : 'btn-secondary'"
          @click="store.toggleHorizon(horizon)"
        >
          T+{{ horizon }}
        </button>
      </div>

      <label class="param-row">
        <span class="param-label">行业分组</span>
        <select class="input select" :value="store.params.industryMatchLevel" @change="setIndustryLevel">
          <option value="primary">同行业（一级）</option>
          <option value="full">同行业（全路径）</option>
        </select>
      </label>

      <div class="param-actions">
        <button class="btn btn-primary" :disabled="store.running" @click="handleRun">
          {{ store.running ? '检索中…' : '开始检索' }}
        </button>
        <button
          v-if="store.running"
          class="btn btn-secondary"
          :disabled="store.stopping"
          @click="handleCancel"
        >
          {{ store.stopping ? '正在停止…' : '取消' }}
        </button>
        <button v-if="store.hasResult" class="btn btn-ghost" :disabled="store.running" @click="store.resetParams()">
          重置参数
        </button>
      </div>
    </section>

    <!-- 进度 / 错误 -->
    <section v-if="store.running" class="progress-panel">
      <div class="progress-track">
        <div class="progress-fill" :style="{ width: `${progressPercent}%` }"></div>
      </div>
      <span class="progress-text">
        {{ store.progress?.phase === 'aggregate' ? '汇总统计…' : '扫描中' }}
        已扫描 {{ store.progress?.processed ?? 0 }} / {{ store.progress?.total ?? 0 }} 只（{{ progressPercent.toFixed(0) }}%）
      </span>
    </section>

    <p v-if="store.error" class="alert alert-danger">
      <span>检索失败：{{ store.error }}</span>
      <button class="btn btn-secondary btn-sm" @click="handleRun">重试</button>
    </p>

    <p v-if="store.result && store.result.warnings.length" class="warning-list">
      <span v-for="warning in store.result.warnings" :key="warning" class="tag tag-warning">{{ warning }}</span>
    </p>

    <!-- 当前形态 -->
    <details class="panel chart-section" :open="sectionOpen.current" @toggle="onSectionToggle('current', $event)">
      <summary class="section-header">
        <h2 class="section-title">当前形态</h2>
        <span v-if="store.result" class="section-subtitle">
          {{ store.result.current.startDate }} ~ {{ store.result.current.endDate }}
          · {{ store.result.request.windowLength }} 根
          · 行业：{{ store.result.current.industry ?? '未同步' }}
        </span>
        <span v-else-if="selected" class="section-subtitle">选中标的后点击「开始检索」</span>
      </summary>
      <p v-if="currentError" class="alert alert-danger">{{ currentError }}</p>
      <div v-else-if="currentLoading" class="chart-placeholder">加载中…</div>
      <div v-else-if="currentKlines.length === 0" class="chart-placeholder">
        {{ selected ? '暂无该标的日线数据' : '请先搜索并选择一只标的' }}
      </div>
      <div v-else class="chart-box">
        <KlineChartPanel
          ref="currentPanel"
          :klines="currentKlines"
          period="d"
          :stock-code="selected?.code ?? ''"
          height-mode="fixed"
          :zones="currentZones"
        />
      </div>
    </details>

    <!-- 10 日收益预测（首要结论，位于「当前形态」之后） -->
    <details v-if="store.result" class="panel forecast-panel" :open="sectionOpen.forecast" @toggle="onSectionToggle('forecast', $event)">
      <summary class="section-header">
        <h2 class="section-title">10 日收益预测</h2>
        <span class="section-subtitle">{{ forecastSubtitle }}</span>
      </summary>

      <template v-if="forecast && forecast.available && forecastPrediction">
        <div class="forecast-grid">
          <div class="forecast-cell">
            <span class="forecast-label">p10</span>
            <span class="forecast-value">{{ formatPercent(forecastPrediction.p10) }}</span>
          </div>
          <div class="forecast-cell">
            <span class="forecast-label">p25</span>
            <span class="forecast-value">{{ formatPercent(forecastPrediction.p25) }}</span>
          </div>
          <div class="forecast-cell forecast-cell-primary">
            <span class="forecast-label">中位数 (p50)</span>
            <span class="forecast-value">{{ formatPercent(forecastPrediction.median) }}</span>
          </div>
          <div class="forecast-cell">
            <span class="forecast-label">p75</span>
            <span class="forecast-value">{{ formatPercent(forecastPrediction.p75) }}</span>
          </div>
          <div class="forecast-cell">
            <span class="forecast-label">p90</span>
            <span class="forecast-value">{{ formatPercent(forecastPrediction.p90) }}</span>
          </div>
          <div class="forecast-cell">
            <span class="forecast-label">均值</span>
            <span class="forecast-value">{{ formatPercent(forecastPrediction.mean) }}</span>
          </div>
          <div class="forecast-cell">
            <span class="forecast-label">上涨占比</span>
            <span class="forecast-value">
              <template v-if="forecastPrediction.winRate !== null">{{ formatPercent(forecastPrediction.winRate) }}</template>
              <template v-else class="forecast-unavailable">胜率不可用（模型内部不一致）</template>
            </span>
          </div>
          <div class="forecast-cell">
            <span class="forecast-label">胜率差（vs 基线 10 日）</span>
            <span class="forecast-value">
              <template v-if="forecastPrediction.winRate !== null">{{ formatWinRateDelta(forecastPrediction.winRateDelta) }}</template>
              <template v-else>—</template>
            </span>
          </div>
        </div>
        <p class="hint" v-if="forecastPrediction.quantilesMonotonicAdjusted">
          本次分位数输出发生过单调化修正。
        </p>
        <p class="hint">
          模型 {{ forecast.modelVersion }} · 训练截止 {{ forecast.trainedUntil }} ·
          基于历史形态特征训练得到的 10 日收益分位与上涨占比，样本外时间切分评估下的描述性输出，
          不是对未来概率的承诺、不构成投资建议；前复权因子依赖未来分红送转，存在轻微前视。
          <span v-if="forecast.evalSummary">评估区间 {{ forecast.evalSummary.evalStart }} ~ {{ forecast.evalSummary.evalEnd }}，按周时间块 {{ forecast.evalSummary.weeklyBlockCount }} 个。</span>
        </p>
      </template>
      <p v-else class="hint hint-warning">
        预测不可用：{{ forecast?.unavailable?.reason ?? '模型未加载' }}
      </p>
    </details>

    <!-- 统计表（放在分布图上方：先看关键数字，再看形状） -->
    <details v-if="store.result" class="panel table-panel" :open="sectionOpen.stats" @toggle="onSectionToggle('stats', $event)">
      <summary class="section-header">
        <h2 class="section-title">周期统计</h2>
        <span class="section-subtitle">
          命中样本 {{ store.hitCount }} 条
          <template v-if="baselineAvailable"> · 基线样本 {{ store.result.baseline.sampleSize }}</template>
        </span>
      </summary>
      <table class="result-table">
        <thead>
          <tr>
            <th>周期</th>
            <th>样本数</th>
            <th>命中胜率</th>
            <th v-if="baselineAvailable">基线胜率</th>
            <th v-if="baselineAvailable">胜率差</th>
            <th>中位数</th>
            <th>均值</th>
            <th>p10</th>
            <th>p25</th>
            <th>p75</th>
            <th>p90</th>
            <th>MFE</th>
            <th>MAE</th>
            <th v-if="baselineAvailable">vs 随机基线（中位数差 / 百分位）</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in aggregateRows" :key="row.horizon">
            <td>T+{{ row.horizon }}</td>
            <td>{{ row.sampleSize }}</td>
            <td>{{ formatPercent(row.winRate) }}</td>
            <td v-if="baselineAvailable">{{ formatPercent(baselineWinRate(row.horizon)) }}</td>
            <td v-if="baselineAvailable">{{ formatWinRateDelta(winRateDelta(row.horizon)) }}</td>
            <td>{{ formatPercent(row.median) }}</td>
            <td>{{ formatPercent(row.mean) }}</td>
            <td>{{ formatPercent(row.p10) }}</td>
            <td>{{ formatPercent(row.p25) }}</td>
            <td>{{ formatPercent(row.p75) }}</td>
            <td>{{ formatPercent(row.p90) }}</td>
            <td>{{ formatPercent(row.mfe) }}</td>
            <td>{{ formatPercent(row.mae) }}</td>
            <td v-if="baselineAvailable">
              <span v-for="cmp in comparisonRows.filter(item => item.horizon === row.horizon)" :key="cmp.horizon">
                {{ formatPercent(cmp.medianDelta) }} /
                {{ cmp.baselinePercentile === null ? '—' : cmp.baselinePercentile.toFixed(0) }}
              </span>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-if="store.insufficientSample" class="hint hint-warning">总体样本不足，胜率与均值不可用。</p>
    </details>

    <!-- 扇形图 -->
    <details v-if="store.result" class="panel" :open="sectionOpen.fan" @toggle="onSectionToggle('fan', $event)">
      <summary class="section-header">
        <h2 class="section-title">相似历史片段后续行情分布</h2>
        <span class="section-subtitle">
          命中 {{ diagnostics?.hitsSameIndustry ?? 0 }} 条同行业 /
          {{ diagnostics?.hitsOtherIndustry ?? 0 }} 条非同行业 /
          {{ diagnostics?.hitsMissingIndustry ?? 0 }} 条行业缺失
        </span>
      </summary>
      <SimilarityFanChart
        :horizons="store.result.request.horizons"
        :summary="store.result.aggregate"
        :baseline="baselineAvailable ? store.result.baseline.overall : null"
        :actual="actualReturns"
      />
      <p v-if="store.insufficientSample" class="hint hint-warning">样本不足，仅供观察，不给出胜率类结论。</p>
      <p v-if="!baselineAvailable" class="hint">随机基线不可用，未做对照。</p>
    </details>

    <!-- 命中列表 -->
    <details v-if="store.result" class="panel table-panel" :open="sectionOpen.hits" @toggle="onSectionToggle('hits', $event)">
      <summary class="section-header">
        <h2 class="section-title">命中片段</h2>
        <span class="section-subtitle">
          命中 {{ store.hitCount }} 条 · 扫描 {{ diagnostics?.scannedStocks ?? 0 }} 只 /
          {{ diagnostics?.scannedWindows ?? 0 }} 个窗口 · 耗时 {{ diagnostics?.elapsedMs ?? 0 }}ms
          <template v-if="diagnostics?.truncated"> · 结果已截断</template>
        </span>
      </summary>
      <p v-if="store.hitCount === 0" class="hint">没有满足门槛的相似片段，可放宽形状门槛或换窗口长度。</p>
      <table v-else class="result-table">
        <thead>
          <tr>
            <th>标的</th>
            <th>形态区间</th>
            <th>相似度</th>
            <th v-for="horizon in store.result.request.horizons" :key="horizon">T+{{ horizon }}</th>
            <th>标签</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="hit in store.hits"
            :key="`${hit.stockCode}@${hit.startDate}`"
            :class="{ active: store.selectedHit === hit }"
            @click="onHitClick(hit)"
          >
            <td>
              <span class="stock-code">{{ hit.stockCode }}</span>
              <span class="stock-name">{{ hit.stockName ?? '' }}</span>
            </td>
            <td class="date-range">{{ hit.startDate }} ~ {{ hit.endDate }}</td>
            <td>{{ hit.score.toFixed(3) }}</td>
            <td v-for="(value, index) in hit.forwardReturns" :key="index">
              {{ formatPercent(value) }}
            </td>
            <td class="tag-cell">
              <span v-if="hit.industryPeer" class="tag tag-industry">同行业</span>
              <span v-if="hit.context.isSt" class="tag tag-st">当前 ST</span>
              <span v-if="!hit.industry" class="tag">行业缺失</span>
              <span class="tag">{{ bucketLabels[hit.context.trend] }}</span>
            </td>
          </tr>
        </tbody>
      </table>
      <div v-if="store.hasMoreHits" class="load-more">
        <span class="load-more-hint">已加载 {{ store.hits.length }} / {{ store.totalHits }} 条</span>
        <button class="btn btn-secondary btn-sm" :disabled="store.loadingMore" @click="store.loadMore()">
          {{ store.loadingMore ? '加载中…' : `加载更多（每页 ${store.result.hitPageSize} 条）` }}
        </button>
      </div>
      <p v-else-if="store.totalHits > 0" class="hint">已显示全部 {{ store.totalHits }} 条命中。</p>
    </details>

    <!-- 片段预览 -->
    <details v-if="store.result && store.selectedHit" class="panel chart-section" :open="sectionOpen.preview" @toggle="onSectionToggle('preview', $event)">
      <summary class="section-header">
        <h2 class="section-title">片段预览</h2>
        <span class="section-subtitle">
          {{ store.selectedHit.stockCode }} {{ store.selectedHit.stockName ?? '' }}
          · {{ store.selectedHit.startDate }} ~ {{ store.selectedHit.endDate }}
          · 行业：{{ store.selectedHit.industry ?? '未同步' }}
        </span>
      </summary>
      <p v-if="previewError" class="alert alert-danger">{{ previewError }}</p>
      <div v-else-if="previewLoading" class="chart-placeholder">加载中…</div>
      <div v-else-if="previewKlines.length === 0" class="chart-placeholder">暂无该标的日线数据</div>
      <div v-else class="chart-box">
        <KlineChartPanel
          ref="previewPanel"
          :klines="previewKlines"
          period="d"
          :stock-code="store.selectedHit.stockCode"
          height-mode="fixed"
          :zones="previewZones"
          :focus-index="previewWindowIndex"
        />
      </div>
    </details>

    <!-- 同行业 vs 非同行业 -->
    <details v-if="store.result" class="panel table-panel" :open="sectionOpen.industry" @toggle="onSectionToggle('industry', $event)">
      <summary class="section-header">
        <h2 class="section-title">同行业 vs 非同行业</h2>
        <span class="section-subtitle">
          分组口径 {{ store.result.request.industryMatchLevel === 'primary' ? '一级行业' : '全路径' }} ·
          样本数不足 10 时不显示胜率
          <template v-if="store.result.request.scope === 'stock'"> · 本股范围无对照样本</template>
        </span>
      </summary>
      <table class="result-table">
        <thead>
          <tr>
            <th>周期</th>
            <th>同行业 n</th>
            <th>同行业胜率</th>
            <th>同行业 95% 区间</th>
            <th>非同行业 n</th>
            <th>非同行业胜率</th>
            <th>非同行业 95% 区间</th>
            <th>胜率差</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in store.result.industryComparison" :key="row.horizon">
            <td>T+{{ row.horizon }}</td>
            <td>{{ row.sameIndustry.sampleSize }}</td>
            <td>{{ formatPercent(row.sameIndustry.winRate) }}</td>
            <td>{{ formatInterval(row.sameIndustry.ciLower, row.sameIndustry.ciUpper) }}</td>
            <td>{{ row.otherIndustry.sampleSize }}</td>
            <td>{{ formatPercent(row.otherIndustry.winRate) }}</td>
            <td>{{ formatInterval(row.otherIndustry.ciLower, row.otherIndustry.ciUpper) }}</td>
            <td>{{ formatWinRateDelta(row.winRateDelta) }}</td>
          </tr>
        </tbody>
      </table>
      <p class="hint">
        命中样本之间存在相关性（同一标的多个窗口、同行业标的共享行业冲击），区间为描述性统计，
        不构成显著性结论。
      </p>
    </details>

    <!-- 条件分层 -->
    <details v-if="store.result" class="panel" :open="sectionOpen.conditions" @toggle="onSectionToggle('conditions', $event)">
      <summary class="section-header">
        <h2 class="section-title">条件分层</h2>
        <span class="section-subtitle">
          按前置趋势 / 波动率 / 量能 / 市场环境分层，桶内样本不足 10 条时不给结论
          <template v-if="store.result.request.scope === 'stock'">
            ·（本股范围下「市场环境」由该股自身走势判定，参考意义有限）
          </template>
        </span>
      </summary>
      <details v-for="group in conditionGroups" :key="group.dimension" class="condition-group">
        <summary>{{ group.label }}（{{ group.buckets.length }} 档）</summary>
        <p v-if="group.buckets.length === 0" class="hint">本次命中没有可用的分档样本。</p>
        <table v-else class="result-table">
          <thead>
            <tr>
              <th>分档</th>
              <th v-for="horizon in store.result.request.horizons" :key="horizon">T+{{ horizon }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="bucket in group.buckets" :key="bucket.bucket">
              <td>{{ bucketLabels[bucket.bucket] ?? bucket.bucket }}</td>
              <td v-for="stat in bucket.stats" :key="stat.horizon">
                <template v-if="stat.insufficientSample">
                  样本 {{ stat.sampleSize }}（不足）
                </template>
                <template v-else>
                  中位 {{ formatPercent(stat.median) }} · 胜率 {{ formatPercent(stat.winRate) }} · n={{ stat.sampleSize }}
                </template>
              </td>
            </tr>
          </tbody>
        </table>
      </details>
    </details>

    <!-- 口径说明 -->
    <details v-if="store.result" class="panel notes" :open="sectionOpen.notes" @toggle="onSectionToggle('notes', $event)">
      <summary class="section-header">
        <h2 class="section-title">参数与口径</h2>
      </summary>
      <ul class="note-list">
        <li>
          窗口 {{ store.result.request.windowLength }} 根 · 范围
          {{ store.result.request.scope === 'market' ? '全市场' : '本股历史' }} ·
          门槛 {{ store.result.request.minShapeSimilarity }} · 条数 {{ store.result.request.topK }} ·
          截止 {{ store.result.request.asOfDate }}
        </li>
        <li>
          行业分组口径：{{ store.result.request.industryMatchLevel === 'primary' ? '一级行业' : '全路径' }}
          （行业<strong>只用于</strong>「同行业 vs 非同行业」的胜率对照，不参与排序、不影响相似度与命中集合）
        </li>
        <li>
          候选池只排除场内基金与北交所；<strong>未按历史 ST 状态过滤</strong>（库内只有当前名称），
          当前名称含 ST 的标的仍会进池，命中的该类样本打"当前 ST"标签，ST 时期的 ±5% 样本也在统计内。
          退市标的按 includeInactive 纳入。
        </li>
        <li>
          行业为当前分类，历史片段按当前归属分组，存在前视偏差；命中样本之间存在相关性
          （同一标的多个窗口、同行业标的共享行业冲击），对照表中的区间为描述性统计，不作为显著性结论。
        </li>
        <li>
          页面不提供超额收益与市场基准：绝对收益未扣除大盘涨跌，牛熊环境下会整体偏高或偏低。
          本次扫描 {{ diagnostics?.scannedStocks ?? 0 }} 只标的，基线样本 {{ diagnostics?.baselineSamples ?? 0 }} 条。
        </li>
        <li>
          <strong>历史相似样本口径</strong>（命中列表、周期统计、扇形图、条件分层、同行业对照）：
          样本来自历史相似片段、不代表未来，胜率是<strong>历史样本占比</strong>而非对未来的概率承诺；
          本期不提供超额收益与市场基准，行业只用于分组与统计而不参与排序、行业为当前分类因而存在前视偏差，
          命中样本存在相关性因此区间仅供参考，未按历史 ST 状态过滤。
        </li>
        <li>
          <strong>模型预测口径</strong>（上方「10 日收益预测」区块）：
          模型基于历史形态特征训练得到 10 日收益分位与上涨占比，是样本外时间切分验证下的描述性输出，
          不是对未来概率的承诺、不构成投资建议；训练截止日与前复权因子依赖未来分红送转带来的轻微前视已在区块内标注。
        </li>
      </ul>
    </details>
  </div>
</template>

<style scoped lang="scss">
.pattern-similarity-view {
  gap: var(--space-3);
  overflow-y: auto;
}

.panel {
  /* .page 是固定高度的纵向 flex 容器；不锁住收缩，表格面板（overflow-x: auto）
     会因为自动最小高度为 0 被压扁，导致内容被裁切 */
  flex: 0 0 auto;
  background: var(--bg-primary);
  border: 1px solid var(--border-color-light);
  border-radius: var(--radius-md);
  padding: var(--space-3);
}

.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
}

.search-block {
  position: relative;
}

.filter-field {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.filter-label,
.param-label {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
  white-space: nowrap;
}

.filter-keyword {
  width: 17rem;
}

.param-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.param-actions {
  display: flex;
  gap: var(--space-2);
  margin-left: auto;
}

.input-number {
  width: 5.5rem;
}

.select {
  width: 9rem;
}

.checkbox-field {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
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
  gap: var(--space-2);
  width: 100%;
  padding: var(--space-2) var(--space-3);
  background: transparent;
  border: none;
  border-bottom: 1px solid var(--border-color-light);
  color: var(--text-primary);
  font-size: var(--font-size-sm);
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--bg-hover);
  }
}

.candidate-code {
  font-family: monospace;
  color: var(--text-secondary);
}

.candidate-exchange {
  margin-left: auto;
  font-size: var(--font-size-xs);
  color: var(--text-tertiary);
}

.selected-security {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.progress-panel {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.progress-track {
  flex: 1;
  height: 6px;
  background: var(--bg-tertiary);
  border-radius: var(--radius-pill);
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background: var(--color-primary);
  transition: width 0.2s ease;
}

.progress-text {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
  white-space: nowrap;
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
}

.warning-list {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin: 0;
}

.tag-warning {
  color: var(--color-warning-dark, #92400e);
  background: rgba(245, 158, 11, 0.16);
}

.tag-industry {
  color: var(--color-primary);
  background: rgba(59, 130, 246, 0.14);
}

.tag-st {
  color: var(--color-danger-dark);
  background: var(--bg-danger-subtle);
}

.section-header {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: flex-start;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
  cursor: pointer;
  user-select: none;
  list-style: none;

  &::-webkit-details-marker {
    display: none;
  }

  &::before {
    content: '';
    flex: 0 0 auto;
    align-self: center;
    width: 6px;
    height: 6px;
    border-right: 1.5px solid var(--text-secondary);
    border-bottom: 1.5px solid var(--text-secondary);
    transform: rotate(-45deg);
  }

  > .section-subtitle {
    margin-left: auto;
  }
}

.panel[open] > .section-header::before {
  transform: rotate(45deg);
}

.panel:not([open]) > .section-header {
  margin-bottom: 0;
}

.section-title {
  margin: 0;
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
  color: var(--text-primary);
}

.section-subtitle {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.chart-box {
  height: 450px;
}

.chart-placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 8rem;
  font-size: var(--font-size-sm);
  color: var(--text-tertiary);
  border: 1px dashed var(--border-color-light);
  border-radius: var(--radius-sm);
}

.table-panel {
  overflow-x: auto;
}

.load-more {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-3);
  padding: var(--space-3) 0 0;
}

.load-more-hint {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.result-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--font-size-xs);

  th,
  td {
    padding: var(--space-2);
    border-bottom: 1px solid var(--border-color-light);
    text-align: right;
    white-space: nowrap;
  }

  th {
    font-weight: var(--font-weight-semibold);
    color: var(--text-secondary);
    background: var(--bg-secondary);
    position: sticky;
    top: 0;
  }

  th:first-child,
  td:first-child,
  td.date-range,
  td.tag-cell {
    text-align: left;
  }

  tbody tr {
    cursor: pointer;

    &:hover {
      background: var(--bg-hover);
    }

    &.active {
      background: var(--bg-active);
    }
  }
}

.stock-code {
  font-family: monospace;
  color: var(--text-secondary);
  margin-right: var(--space-2);
}

.stock-name {
  color: var(--text-primary);
}

.tag-cell {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.hint {
  margin: var(--space-2) 0 0;
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.hint-warning {
  color: var(--color-warning-dark, #92400e);
}

.condition-group {
  border-top: 1px solid var(--border-color-light);
  padding: var(--space-2) 0;

  summary {
    cursor: pointer;
    font-size: var(--font-size-sm);
    color: var(--text-primary);
  }
}

.notes {
  .note-list {
    margin: var(--space-2) 0 0;
    padding-left: 1.2rem;
    font-size: var(--font-size-xs);
    line-height: 1.7;
    color: var(--text-secondary);
  }
}

.forecast-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr));
  gap: var(--space-2);
  margin-top: var(--space-2);
}

.forecast-cell {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: var(--space-2) var(--space-3);
  background: var(--bg-secondary);
  border: 1px solid var(--border-color-light);
  border-radius: var(--radius-sm);
}

.forecast-cell-primary {
  border-color: var(--color-primary, var(--border-color-strong));
}

.forecast-label {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.forecast-value {
  font-size: var(--font-size-base);
  font-weight: 600;
  color: var(--text-primary);
}

.forecast-unavailable {
  font-size: var(--font-size-xs);
  font-weight: 400;
  color: var(--color-warning-dark, #92400e);
}
</style>
