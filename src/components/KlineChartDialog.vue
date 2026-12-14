<script setup lang="ts">
/**
 * K线弹窗组件
 *
 * - 复用 Modal 包裹，顶部提供周期与复权切换
 * - 图表渲染、tooltip、指标能力由共享组件 KlineChartPanel 承担
 * - 弹窗启用交易标注（B/S/D），不显示形态标注
 * - 行情库无数据时显示同步提示
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import Modal from './Modal.vue';
import KlineChartPanel from './KlineChartPanel.vue';
import { getPricePrecision } from '../utils/formatPrice';
import { KLINE_PERIODS, KLINE_PERIOD_LABELS, type KlineData, type KlinePeriod, type TradeRecord } from '../types';

const props = defineProps<{
  /** 是否显示弹窗 */
  modelValue: boolean;
  /** 股票代码 */
  stockCode: string;
  /** 股票名称 */
  stockName: string;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
}>();

/** 价格显示精度（基金3位小数，股票2位小数） */
const pricePrecision = computed(() => getPricePrecision(props.stockCode));

/** 当前复权方式 */
const adjustType = ref<'' | 'qfq'>('qfq');
/** 当前K线周期（默认日线） */
const period = ref<KlinePeriod>('d');
/** 是否正在加载数据 */
const isLoading = ref(false);
/** 是否无数据 */
const isEmpty = ref(false);
/** 加载错误信息 */
const errorMsg = ref('');
/** K 线数据 */
const klines = ref<KlineData[]>([]);
/** 交易记录 */
const trades = ref<TradeRecord[]>([]);

void pricePrecision.value;

/**
 * 构建空数据提示文案（同时体现周期与复权类型）
 * 数据来源为行情库，因此提示先完成行情数据同步
 */
function buildEmptyMessage(adjust: '' | 'qfq', p: KlinePeriod): string {
  const adjustLabel = adjust === 'qfq' ? '前复权' : '不复权';
  return `暂无${KLINE_PERIOD_LABELS[p]}${adjustLabel}数据，请在「K线查看 → 行情更新」按区间补充`;
}

/**
 * 加载K线数据和交易记录
 */
async function loadChartData(showEmptyMsg = true): Promise<void> {
  if (!props.stockCode) return;

  isLoading.value = true;
  if (showEmptyMsg) {
    isEmpty.value = false;
    errorMsg.value = '';
  }

  try {
    const [nextKlines, nextTrades]: [KlineData[], TradeRecord[]] = await Promise.all([
      window.klineAPI.getChartData(props.stockCode, adjustType.value, period.value),
      window.klineAPI.getTradeRecords(props.stockCode),
    ]);

    if (nextKlines.length === 0) {
      isEmpty.value = true;
      klines.value = [];
      trades.value = [];
      if (showEmptyMsg) {
        errorMsg.value = buildEmptyMessage(adjustType.value, period.value);
      }
    } else {
      isEmpty.value = false;
      errorMsg.value = '';
      await nextTick();
      klines.value = nextKlines;
      trades.value = nextTrades;
    }
  } catch (error) {
    isEmpty.value = true;
    if (showEmptyMsg) {
      errorMsg.value = error instanceof Error ? error.message : '加载数据失败';
    }
  } finally {
    isLoading.value = false;
  }
}

/**
 * 切换复权方式
 */
async function switchAdjustType(type: '' | 'qfq'): Promise<void> {
  if (adjustType.value === type) return;

  const previousAdjustType = adjustType.value;
  const wasEmpty = isEmpty.value;

  adjustType.value = type;
  await loadChartData(false);

  if (isEmpty.value && !wasEmpty) {
    adjustType.value = previousAdjustType;
    isEmpty.value = false;
    errorMsg.value = buildEmptyMessage(type, period.value);
  }
}

/**
 * 切换K线周期（日/周/月）
 * 与复权切换同样的「切换 + 空数据回滚」策略
 */
async function switchPeriod(next: KlinePeriod): Promise<void> {
  if (period.value === next) return;

  const previousPeriod = period.value;
  const wasEmpty = isEmpty.value;

  period.value = next;
  await loadChartData(false);

  if (isEmpty.value && !wasEmpty) {
    period.value = previousPeriod;
    isEmpty.value = false;
    errorMsg.value = buildEmptyMessage(adjustType.value, next);
  }
}

function handleClose(): void {
  emit('update:modelValue', false);
}

// 监听弹窗打开，加载数据
watch(() => props.modelValue, async (visible) => {
  if (visible) {
    adjustType.value = 'qfq';
    period.value = 'd';
    isEmpty.value = false;
    errorMsg.value = '';
    await nextTick();
    await loadChartData();
  }
});

onBeforeUnmount(() => {
  klines.value = [];
  trades.value = [];
});
</script>

<template>
  <Modal
    :model-value="modelValue"
    :title="`${stockName} (${stockCode}) - K线图`"
    :close-on-overlay-click="true"
    width="94%"
    max-width="1120px"
    @update:model-value="handleClose"
  >
    <div class="kline-chart-dialog">
      <!-- 周期切换 + 复权方式切换 -->
      <div class="chart-toolbar">
        <div class="adjust-switcher">
          <span class="adjust-label">周期：</span>
          <button
            v-for="p in KLINE_PERIODS"
            :key="p"
            class="adjust-btn"
            :class="{ active: period === p }"
            @click="switchPeriod(p)"
          >
            {{ KLINE_PERIOD_LABELS[p] }}
          </button>
        </div>

        <div class="adjust-switcher">
          <span class="adjust-label">复权方式：</span>
          <button
            class="adjust-btn"
            :class="{ active: adjustType === 'qfq' }"
            @click="switchAdjustType('qfq')"
          >
            前复权
          </button>
          <button
            class="adjust-btn"
            :class="{ active: adjustType === '' }"
            @click="switchAdjustType('')"
          >
            不复权
          </button>
        </div>
      </div>

      <!-- K线图区域 -->
      <div class="chart-container">
        <div v-if="isLoading" class="chart-loading">
          <span class="spinner-large"></span>
          <span>加载中...</span>
        </div>

        <div v-else-if="isEmpty" class="chart-empty">
          <span v-if="errorMsg" class="error-msg">{{ errorMsg }}</span>
          <span v-else>本地行情库暂无该股票数据，请在「K线查看 → 行情更新」按区间补充</span>
        </div>

        <KlineChartPanel
          v-else
          :klines="klines"
          :period="period"
          :stock-code="stockCode"
          height-mode="fixed"
          :show-trade-markers="true"
          :trades="trades"
        />
      </div>

      <!-- 操作提示 -->
      <div v-if="!isEmpty" class="chart-hint">
        悬停查看K线数据 | 滚轮缩放 | 拖动平移
      </div>
    </div>
  </Modal>
</template>

<style scoped lang="scss">
.kline-chart-dialog {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.chart-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-3);
}

.adjust-switcher {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.adjust-label {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.adjust-btn {
  padding: var(--space-1) var(--space-3);
  font-size: var(--font-size-xs);
  border: 1px solid var(--border-color-strong);
  border-radius: var(--radius-sm);
  background: var(--bg-primary);
  color: var(--text-primary);
  cursor: pointer;
  transition: all 0.2s;

  &:hover {
    border-color: var(--color-info);
    color: var(--color-info);
  }

  &.active {
    background: var(--color-info);
    border-color: var(--color-info);
    color: var(--text-on-color);
  }
}

.chart-container {
  position: relative;
  width: 100%;
  height: 450px;
  background: var(--bg-primary);
  overflow: hidden;
}

.chart-loading {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-3);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}

.spinner-large {
  display: inline-block;
  width: 32px;
  height: 32px;
  border: 3px solid var(--border-color-light);
  border-top-color: var(--color-info);
  border-radius: var(--radius-circle);
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.chart-empty {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-tertiary);
  font-size: var(--font-size-sm);
}

.error-msg {
  color: var(--color-danger);
}

.chart-hint {
  font-size: var(--font-size-xs);
  color: var(--text-tertiary);
  text-align: center;
}
</style>
