<script setup lang="ts">
/**
 * 后续走势分位数扇形图
 *
 * 横轴为后续周期（交易日，按数值比例分布），纵轴为累计收益。
 * 不画「预测曲线」：主图是 p10/p25/p50/p75/p90 分位带，另叠加
 * 随机基线 p25~p75 虚线带与当前标的实际已走出的部分（虚线）。
 */
import type { ForwardReturnSummary } from '@shared/types';
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';

const props = withDefaults(
  defineProps<{
    /** 请求的周期（升序） */
    horizons: number[];
    /** 命中样本的周期统计（与 horizons 对齐）；null 表示无结果 */
    summary: ForwardReturnSummary[] | null;
    /** 随机基线统计（与 horizons 对齐）；不可用时为 null */
    baseline?: ForwardReturnSummary[] | null;
    /** 当前标的形态之后实际累计收益（与 horizons 对齐，缺失为 null） */
    actual?: Array<number | null>;
    height?: number;
  }>(),
  {
    baseline: null,
    actual: () => [],
    height: 260,
  }
);

const canvasRef = ref<HTMLCanvasElement | null>(null);
const wrapperRef = ref<HTMLDivElement | null>(null);
let rafId: number | null = null;
let resizeObserver: ResizeObserver | null = null;

const PADDING = { left: 52, right: 14, top: 30, bottom: 26 };

interface Point {
  x: number;
  y: number;
}

function toPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function collectValues(): number[] {
  const values: number[] = [];
  for (const stat of props.summary ?? []) {
    for (const value of [stat.p10, stat.p25, stat.median, stat.p75, stat.p90]) {
      if (value !== null) values.push(value);
    }
  }
  for (const stat of props.baseline ?? []) {
    for (const value of [stat.p25, stat.p75]) {
      if (value !== null) values.push(value);
    }
  }
  for (const value of props.actual) {
    if (value !== null && Number.isFinite(value)) values.push(value);
  }
  values.push(0);
  return values;
}

function draw(): void {
  const canvas = canvasRef.value;
  const wrapper = wrapperRef.value;
  const summary = props.summary;
  if (!canvas || !wrapper || !summary || summary.length === 0) {
    return;
  }

  const dpr = window.devicePixelRatio || 1;
  const width = wrapper.clientWidth;
  const height = props.height;
  canvas.width = Math.max(1, width * dpr);
  canvas.height = Math.max(1, height * dpr);
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  const maxHorizon = Math.max(...props.horizons, 1);
  const plotWidth = Math.max(1, width - PADDING.left - PADDING.right);
  const plotHeight = Math.max(1, height - PADDING.top - PADDING.bottom);
  const values = collectValues();
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const span = rawMax - rawMin || 0.01;
  const yMin = rawMin - span * 0.08;
  const yMax = rawMax + span * 0.08;

  const xOf = (horizon: number): number =>
    PADDING.left + (Math.max(0, horizon) / maxHorizon) * plotWidth;
  const yOf = (value: number): number =>
    PADDING.top + ((yMax - value) / (yMax - yMin)) * plotHeight;

  // 网格与坐标轴
  ctx.strokeStyle = 'rgba(128, 128, 128, 0.25)';
  ctx.lineWidth = 1;
  for (const ratio of [0, 0.5, 1]) {
    const value = yMin + (yMax - yMin) * ratio;
    const y = yOf(value);
    ctx.beginPath();
    ctx.moveTo(PADDING.left, y);
    ctx.lineTo(PADDING.left + plotWidth, y);
    ctx.stroke();
  }
  ctx.fillStyle = 'rgba(128, 128, 128, 0.9)';
  ctx.font = '11px sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (const ratio of [0, 0.5, 1]) {
    const value = yMin + (yMax - yMin) * ratio;
    ctx.fillText(toPercent(value), PADDING.left - 6, yOf(value));
  }

  // 零轴
  if (yMin < 0 && yMax > 0) {
    ctx.strokeStyle = 'rgba(128, 128, 128, 0.6)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(PADDING.left, yOf(0));
    ctx.lineTo(PADDING.left + plotWidth, yOf(0));
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 横轴标签
  ctx.fillStyle = 'rgba(128, 128, 128, 0.9)';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (const horizon of props.horizons) {
    ctx.fillText(`T+${horizon}`, xOf(horizon), PADDING.top + plotHeight + 8);
  }

  const seriesPoints = (pick: (stat: ForwardReturnSummary) => number | null): Point[] => {
    const points: Point[] = [];
    summary.forEach((stat, index) => {
      const value = pick(stat);
      if (value === null) return;
      points.push({ x: xOf(props.horizons[index] ?? index), y: yOf(value) });
    });
    return points;
  };

  const drawBand = (upper: Point[], lower: Point[], fill: string): void => {
    if (upper.length === 0 || lower.length === 0) return;
    ctx.beginPath();
    ctx.moveTo(upper[0].x, upper[0].y);
    for (const point of upper.slice(1)) ctx.lineTo(point.x, point.y);
    for (const point of [...lower].reverse()) ctx.lineTo(point.x, point.y);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
  };

  // 主分位带
  drawBand(seriesPoints(stat => stat.p90), seriesPoints(stat => stat.p10), 'rgba(59, 130, 246, 0.12)');
  drawBand(seriesPoints(stat => stat.p75), seriesPoints(stat => stat.p25), 'rgba(59, 130, 246, 0.22)');

  // 基线 p25~p75 虚线带
  const baseline = props.baseline;
  if (baseline && baseline.length > 0) {
    const upper: Point[] = [];
    const lower: Point[] = [];
    baseline.forEach((stat, index) => {
      if (stat.p75 === null || stat.p25 === null) return;
      const x = xOf(props.horizons[index] ?? index);
      upper.push({ x, y: yOf(stat.p75) });
      lower.push({ x, y: yOf(stat.p25) });
    });
    if (upper.length > 0) {
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.9)';
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      upper.forEach((point, index) => (index === 0 ? ctx.moveTo(point.x, point.y) : ctx.lineTo(point.x, point.y)));
      for (const point of [...lower].reverse()) ctx.lineTo(point.x, point.y);
      ctx.closePath();
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // 中位线
  const medianPoints = seriesPoints(stat => stat.median);
  if (medianPoints.length > 0) {
    ctx.strokeStyle = 'rgb(37, 99, 235)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    medianPoints.forEach((point, index) => (index === 0 ? ctx.moveTo(point.x, point.y) : ctx.lineTo(point.x, point.y)));
    ctx.stroke();
  }

  // 实际走势（虚线，缺失处断开）
  if (props.actual.length > 0) {
    ctx.strokeStyle = 'rgb(234, 88, 12)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    let started = false;
    props.actual.forEach((value, index) => {
      if (value === null) {
        started = false;
        return;
      }
      const x = xOf(props.horizons[index] ?? index);
      const y = yOf(value);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    });
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 图例
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const legend: Array<{ label: string; color: string }> = [
    { label: 'p10~p90', color: 'rgb(147, 197, 253)' },
    { label: 'p25~p75', color: 'rgb(96, 165, 250)' },
    { label: '中位数', color: 'rgb(37, 99, 235)' },
  ];
  if (props.baseline) legend.push({ label: '随机基线 p25~p75', color: 'rgb(148, 163, 184)' });
  if (props.actual.length > 0) legend.push({ label: '实际走势', color: 'rgb(234, 88, 12)' });

  let legendX = PADDING.left;
  const legendY = 12;
  ctx.font = '11px sans-serif';
  for (const item of legend) {
    ctx.strokeStyle = item.color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(legendX, legendY);
    ctx.lineTo(legendX + 14, legendY);
    ctx.stroke();
    ctx.fillStyle = 'rgba(107, 114, 128, 1)';
    ctx.fillText(item.label, legendX + 18, legendY);
    legendX += 18 + ctx.measureText(item.label).width + 14;
  }
}

function requestDraw(): void {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
  }
  rafId = requestAnimationFrame(() => {
    rafId = null;
    draw();
  });
}

watch(
  () => [props.horizons, props.summary, props.baseline, props.actual, props.height],
  requestDraw,
  { deep: true }
);

onMounted(() => {
  requestDraw();
  if (typeof ResizeObserver !== 'undefined' && wrapperRef.value) {
    resizeObserver = new ResizeObserver(() => requestDraw());
    resizeObserver.observe(wrapperRef.value);
  }
});

onBeforeUnmount(() => {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  resizeObserver?.disconnect();
  resizeObserver = null;
});
</script>

<template>
  <div ref="wrapperRef" class="fan-chart">
    <canvas ref="canvasRef" class="fan-canvas"></canvas>
    <p v-if="!summary || summary.length === 0" class="fan-empty">暂无统计结果</p>
  </div>
</template>

<style scoped lang="scss">
.fan-chart {
  position: relative;
  width: 100%;
}

.fan-canvas {
  display: block;
  width: 100%;
}

.fan-empty {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 0;
  font-size: var(--font-size-xs);
  color: var(--text-tertiary);
}
</style>
