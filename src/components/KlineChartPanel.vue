<script setup lang="ts">
/**
 * 共享 K 线图表面板
 *
 * 职责：Canvas 绘制（蜡烛/成交量/主图叠加指标/副图/坐标轴）、缩放平移、
 * 悬停 tooltip、指标图例与指标设置弹窗、指标序列计算触发。
 * 数据获取与加载/空态、周期复权控件、证券搜索由宿主负责。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useKlineChart, type ChartZone, type KlineTooltipInfo, type TooltipInfo } from '../composables/useKlineChart';
import { useIndicatorConfig } from '../composables/useIndicatorConfig';
import { computeIndicatorSeries, type IndicatorBundle } from '../../shared/indicators';
import IndicatorSettingsDialog from './IndicatorSettingsDialog.vue';
import { getPricePrecision } from '../utils/formatPrice';
import type {
  IndicatorDisplayValue,
  IndicatorsConfig,
  KlineData,
  KlinePeriod,
  PatternHit,
  SubIndicatorType,
  TradeRecord,
} from '../../shared/types';

const props = withDefaults(defineProps<{
  /** 已归一化的 K 线数据 */
  klines: KlineData[];
  /** K 线周期 */
  period: KlinePeriod;
  /** 证券代码，决定价格精度 */
  stockCode: string;
  /** 高度模式：auto 撑满容器，fixed 固定 450px */
  heightMode?: 'auto' | 'fixed';
  /** 是否绘制交易标注（B/S/D） */
  showTradeMarkers?: boolean;
  /** 是否绘制形态标注（▲/▼/◆） */
  showPatternMarkers?: boolean;
  /** 形态命中 */
  patternHits?: PatternHit[];
  /** 区间高亮（形态窗口 / 后续区间） */
  zones?: ChartZone[];
  /** 数据应用后需要居中的 K 线索引（-1 / null 表示不滚动） */
  focusIndex?: number | null;
  /** 交易记录 */
  trades?: TradeRecord[];
}>(), {
  heightMode: 'auto',
  showTradeMarkers: false,
  showPatternMarkers: false,
  patternHits: () => [],
  zones: () => [],
  focusIndex: null,
  trades: () => [],
});

const canvasRef = ref<HTMLCanvasElement | null>(null);
const chart = useKlineChart(canvasRef);
const indicators = useIndicatorConfig();

/** 价格与叠加指标精度 */
const pricePrecision = computed(() => getPricePrecision(props.stockCode));

/** 指标序列：只在数据或参数变化时重算 */
const bundle = computed<IndicatorBundle>(() =>
  computeIndicatorSeries(
    props.klines.map(kline => ({ high: kline.high, low: kline.low, close: kline.close })),
    indicators.config.value,
  ),
);

/** 实际可用的副图（与绘制顺序一致） */
const subPanes = computed<SubIndicatorType[]>(() => bundle.value.subPanes);

function applyData(): void {
  chart.setData(props.klines, props.showTradeMarkers ? props.trades : [], props.period);
  chart.setIndicators(indicators.config.value, bundle.value);
  if (props.showPatternMarkers) {
    chart.setPatternMarkers(props.patternHits);
  } else {
    chart.clearPatternMarkers();
  }
  chart.setZones(props.zones);
}

/**
 * 数据应用后定位到指定 K 线索引
 *
 * `chart.setData` 会把视图重置到最新数据，因此定位必须放在 setData 之后；
 * 宿主若在 props 更新后的下一个 tick 直接调用 scrollToIndex，可能早于本组件的 setData，
 * 导致定位被随后的 setData 覆盖（表现为始终显示最新 K 线）。
 */
function focusChart(): void {
  const index = props.focusIndex;
  if (index == null || index < 0 || index >= props.klines.length) {
    return;
  }
  chart.scrollToIndex(index);
}

/** 下一帧再定位：此时容器已完成布局，canvas 宽度可用 */
let focusRaf: number | null = null;

function scheduleFocus(): void {
  if (focusRaf !== null) {
    cancelAnimationFrame(focusRaf);
  }
  if (typeof requestAnimationFrame !== 'function') {
    focusChart();
    return;
  }
  focusRaf = requestAnimationFrame(() => {
    focusRaf = null;
    focusChart();
  });
}

watch(
  [() => props.klines, () => props.period, () => props.trades, () => props.showTradeMarkers],
  async () => {
    await nextTick();
    applyData();
    scheduleFocus();
  },
  { immediate: true },
);

// 首次挂载时 watcher 的 nextTick 可能早于容器布局，挂载后再补一次定位
onMounted(() => {
  scheduleFocus();
});

// 仅目标索引变化（数据未变）时也需要重新定位
watch(
  () => props.focusIndex,
  () => scheduleFocus(),
);

watch(
  [() => indicators.config.value, bundle],
  () => {
    chart.setIndicators(indicators.config.value, bundle.value);
  },
);

watch(
  [() => props.patternHits, () => props.showPatternMarkers],
  () => {
    if (props.showPatternMarkers) chart.setPatternMarkers(props.patternHits);
    else chart.clearPatternMarkers();
  },
  { deep: true },
);

watch(
  () => props.zones,
  zones => chart.setZones(zones ?? []),
  { deep: true },
);

/** 指标取值索引（悬停 K 线，无悬停为可见窗口最后一根） */
const legendIndex = chart.legendIndex;

function valueAt(series: ReadonlyArray<number | null> | undefined, index: number): number | null {
  if (!series) return null;
  const value = series[index];
  return value != null && Number.isFinite(value) ? value : null;
}

/** 主图叠加指标图例 */
const mainLegend = computed<IndicatorDisplayValue[]>(() => {
  const index = legendIndex.value;
  const config = indicators.config.value;
  const rows: IndicatorDisplayValue[] = [];

  for (const series of bundle.value.ma) {
    if (!series.visible) continue;
    rows.push({
      label: `MA${series.period}`,
      color: series.color,
      value: valueAt(series.values, index),
      precision: 'price',
    });
  }

  const boll = bundle.value.boll;
  if (boll) {
    rows.push(
      { label: 'BOLL上轨', color: config.boll.colors.band, value: valueAt(boll.upper, index), precision: 'price' },
      { label: 'BOLL中轨', color: config.boll.colors.mid, value: valueAt(boll.mid, index), precision: 'price' },
      { label: 'BOLL下轨', color: config.boll.colors.band, value: valueAt(boll.lower, index), precision: 'price' },
    );
  }

  return rows;
});

interface SubLegendGroup {
  type: SubIndicatorType;
  rows: IndicatorDisplayValue[];
}

/** 各副图窗格图例 */
const subLegend = computed<SubLegendGroup[]>(() => {
  const index = legendIndex.value;
  const config = indicators.config.value;

  return subPanes.value.map((type) => {
    if (type === 'macd' && bundle.value.macd) {
      const { dif, dea, hist } = bundle.value.macd;
      return {
        type,
        rows: [
          { label: 'DIF', color: config.macd.colors.dif, value: valueAt(dif, index), precision: 'fixed2' },
          { label: 'DEA', color: config.macd.colors.dea, value: valueAt(dea, index), precision: 'fixed2' },
          { label: 'MACD', color: config.macd.colors.histUp, value: valueAt(hist, index), precision: 'fixed2' },
        ],
      };
    }
    if (type === 'kdj' && bundle.value.kdj) {
      const { k, d, j } = bundle.value.kdj;
      return {
        type,
        rows: [
          { label: 'K', color: config.kdj.colors.k, value: valueAt(k, index), precision: 'fixed2' },
          { label: 'D', color: config.kdj.colors.d, value: valueAt(d, index), precision: 'fixed2' },
          { label: 'J', color: config.kdj.colors.j, value: valueAt(j, index), precision: 'fixed2' },
        ],
      };
    }
    return {
      type,
      rows: bundle.value.rsi.map(item => ({
        label: `RSI${item.period}`,
        color: item.color,
        value: valueAt(item.values, index),
        precision: 'fixed2' as const,
      })),
    };
  });
});

function formatIndicator(value: number | null, precision: 'price' | 'fixed2'): string {
  if (value == null) return '—';
  return value.toFixed(precision === 'price' ? pricePrecision.value : 2);
}

function toggleMa(period: number): void {
  void indicators.toggleMaLine(period);
}

function toggleBoll(): void {
  const next = JSON.parse(JSON.stringify(indicators.config.value)) as IndicatorsConfig;
  next.boll.visible = !next.boll.visible;
  void indicators.saveIndicators(next);
}

function removeSubPane(type: SubIndicatorType): void {
  void indicators.removeSubPane(type);
}

function handleSave(config: IndicatorsConfig): void {
  void indicators.saveIndicators(config).then((ok) => {
    if (ok) indicators.closeSettings();
  });
}

function handleReset(): void {
  void indicators.resetToDefault();
}

/** 交易/形态标注 tooltip 同步 */
const tooltipInfo = ref<TooltipInfo>(chart.tooltipInfo.value);
const klineTooltipInfo = ref<KlineTooltipInfo>(chart.klineTooltipInfo.value);

function handleMouseMove(event: MouseEvent): void {
  chart.onMouseMove(event);
  tooltipInfo.value = { ...chart.tooltipInfo.value };
  klineTooltipInfo.value = { ...chart.klineTooltipInfo.value };
}

function formatPrice(value: number): string {
  return value.toFixed(pricePrecision.value);
}

function formatChange(value: number): string {
  const sign = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${sign}${Math.abs(value).toFixed(pricePrecision.value)}`;
}

function formatPercent(value: number): string {
  const sign = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${sign}${Math.abs(value).toFixed(pricePrecision.value)}%`;
}

/** 宿主可直接滚动定位（相似性页命中联动） */
defineExpose({
  scrollToIndex: (index: number): void => chart.scrollToIndex(index),
  drawChart: (): void => chart.drawChart(),
});

onBeforeUnmount(() => {
  if (focusRaf !== null) {
    cancelAnimationFrame(focusRaf);
    focusRaf = null;
  }
  chart.destroy();
});
</script>

<template>
  <div class="kline-panel" :class="[`height-${props.heightMode}`]">
    <canvas
      ref="canvasRef"
      class="kline-canvas"
      @mousedown="chart.onMouseDown"
      @mousemove="handleMouseMove"
      @mouseup="chart.onMouseUp"
      @mouseleave="chart.onMouseLeave"
      @wheel="chart.onWheel"
    ></canvas>

    <div class="indicator-legend">
      <button
        v-for="row in mainLegend"
        :key="row.label"
        class="legend-item"
        :style="{ color: row.color }"
        type="button"
        :title="row.label"
        @click="row.label.startsWith('MA') ? toggleMa(Number(row.label.slice(2))) : toggleBoll()"
      >
        {{ row.label }}:{{ formatIndicator(row.value, row.precision) }}
      </button>
      <button class="legend-settings" type="button" title="指标设置" aria-label="指标设置" @click="indicators.openSettings">
        ⚙
      </button>
    </div>

    <div
      v-for="(group, index) in subLegend"
      :key="group.type"
      class="sub-legend"
      :style="{ top: (chart.paneTops.value[index] ?? 0) + 4 + 'px' }"
    >
      <button
        class="legend-item legend-remove"
        type="button"
        :title="`移除 ${group.type.toUpperCase()} 副图`"
        @click="removeSubPane(group.type)"
      >
        {{ group.type.toUpperCase() }} ×
      </button>
      <span v-for="row in group.rows" :key="row.label" class="legend-item" :style="{ color: row.color }">
        {{ row.label }}:{{ formatIndicator(row.value, row.precision) }}
      </span>
    </div>

    <div
      v-if="tooltipInfo.visible"
      class="trade-tooltip"
      :class="`placement-${tooltipInfo.placement ?? 'top'}`"
      :style="{ left: tooltipInfo.x + 'px', top: tooltipInfo.y + 'px' }"
    >
      <template v-if="tooltipInfo.patternCode">
        <div class="tooltip-type">{{ tooltipInfo.patternName }}（{{ tooltipInfo.patternCode }}）</div>
        <div class="tooltip-detail">
          <span>方向：{{ tooltipInfo.patternDirection === 'bullish' ? '看涨' : tooltipInfo.patternDirection === 'bearish' ? '看跌' : '转折' }}</span>
          <span v-if="tooltipInfo.patternStrength != null">强度：{{ (tooltipInfo.patternStrength * 100).toFixed(0) }}%</span>
        </div>
      </template>
      <template v-else>
        <div class="tooltip-type" :class="'type-' + tooltipInfo.tradeType.toLowerCase()">
          {{ tooltipInfo.tradeType === 'BUY' ? '买入' : tooltipInfo.tradeType === 'SELL' ? '卖出' : '分红' }}
        </div>
        <div class="tooltip-detail">
          <span>价格：{{ formatPrice(tooltipInfo.tradePrice) }}</span>
          <span>数量：{{ tooltipInfo.tradeCount }}</span>
          <span>持仓：{{ tooltipInfo.holdingCount }}</span>
        </div>
      </template>
    </div>

    <div
      v-if="klineTooltipInfo.visible"
      class="kline-tooltip"
      :class="[`placement-${klineTooltipInfo.placement}`, `trend-${klineTooltipInfo.trend}`]"
      :style="{ left: klineTooltipInfo.x + 'px', top: klineTooltipInfo.y + 'px' }"
    >
      <div class="tooltip-date">{{ klineTooltipInfo.date }}</div>
      <div class="tooltip-row"><span>最高价</span><span>{{ formatPrice(klineTooltipInfo.high) }}</span></div>
      <div class="tooltip-row"><span>最低价</span><span>{{ formatPrice(klineTooltipInfo.low) }}</span></div>
      <div class="tooltip-row"><span>开盘价</span><span>{{ formatPrice(klineTooltipInfo.open) }}</span></div>
      <div class="tooltip-row"><span>收盘价</span><span>{{ formatPrice(klineTooltipInfo.close) }}</span></div>
      <div class="tooltip-row">
        <span>涨跌幅</span>
        <span class="trend-value">
          {{ klineTooltipInfo.changePercent == null ? '—' : formatPercent(klineTooltipInfo.changePercent) }}
        </span>
      </div>
      <div class="tooltip-row">
        <span>涨跌额</span>
        <span class="trend-value">
          {{ klineTooltipInfo.changeAmount == null ? '—' : formatChange(klineTooltipInfo.changeAmount) }}
        </span>
      </div>
      <div
        v-for="row in klineTooltipInfo.indicatorValues"
        :key="row.label"
        class="tooltip-row"
      >
        <span :style="{ color: row.color }">{{ row.label }}</span>
        <span :style="{ color: row.color }">{{ formatIndicator(row.value, row.precision) }}</span>
      </div>
    </div>

    <IndicatorSettingsDialog
      v-model="indicators.settingsVisible.value"
      :config="indicators.config.value"
      :error="indicators.error.value"
      :saving="indicators.saving.value"
      @save="handleSave"
      @reset="handleReset"
    />
  </div>
</template>

<style scoped lang="scss">
.kline-panel {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  border: 1px solid var(--border-color-light);
  border-radius: var(--radius-sm);
  background: var(--bg-primary);

  &.height-fixed {
    height: 450px;
  }
}

.kline-canvas {
  width: 100%;
  height: 100%;
  cursor: grab;
}

.indicator-legend {
  position: absolute;
  inset: 6px auto auto 8px;
  z-index: 5;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  max-width: calc(100% - 80px);
  font-size: var(--font-size-xs);
  line-height: 1.4;
  pointer-events: none;
}

.sub-legend {
  position: absolute;
  left: 8px;
  z-index: 5;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  max-width: calc(100% - 80px);
  font-size: var(--font-size-xs);
  line-height: 1.4;
  pointer-events: none;
}

.legend-item,
.legend-settings {
  padding: 0;
  font: inherit;
  color: inherit;
  background: none;
  border: none;
  cursor: pointer;
  pointer-events: auto;
}

.legend-item {
  white-space: nowrap;
}

.legend-remove {
  color: var(--text-secondary);
}

.legend-settings {
  color: var(--text-secondary);
  font-size: 14px;
}

.trade-tooltip,
.kline-tooltip {
  position: absolute;
  background: var(--chart-tooltip-bg);
  color: var(--text-on-color);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  font-size: var(--font-size-xs);
  pointer-events: none;
  z-index: 10;
  white-space: nowrap;
  transform: translate(-50%, calc(-100% - 14px));

  &.placement-bottom {
    transform: translate(-50%, 14px);
  }
}

.tooltip-type {
  font-weight: 600;
  margin-bottom: var(--space-1);

  &.type-buy { color: var(--color-buy); }
  &.type-sell { color: var(--color-sell); }
  &.type-dividend { color: var(--color-info); }
}

.tooltip-detail {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: var(--font-size-xs);
  color: var(--border-color-strong);
}

.tooltip-date {
  font-weight: 600;
  margin-bottom: var(--space-1);
  color: var(--bg-tertiary);
}

.tooltip-row {
  display: flex;
  justify-content: space-between;
  gap: var(--space-4);
  font-size: var(--font-size-xs);
  line-height: 1.7;
  color: var(--border-color-strong);
}

.kline-tooltip {
  &.trend-up .trend-value { color: var(--color-profit); }
  &.trend-down .trend-value { color: var(--color-loss); }
  &.trend-flat .trend-value { color: var(--text-tertiary); }
}
</style>
