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

const PADDING = { left: 52, right: 14, top: 34, bottom: 26 };

/**
 * 分位带与曲线配色
 *
 * 四个信息层用不同色相区分（紫 / 青 / 靛 / 琥珀 / 绿），
 * 避免只用同色系不同透明度导致「几条线糊在一起」。
 */
const COLORS = {
  outerFill: 'rgba(139, 92, 246, 0.14)',
  outerStroke: 'rgba(139, 92, 246, 0.55)',
  innerFill: 'rgba(13, 148, 136, 0.24)',
  innerStroke: 'rgba(13, 148, 136, 0.85)',
  median: '#4338ca',
  baseline: '#d97706',
  actual: '#15803d',
  axis: 'rgba(128, 128, 128, 0.9)',
} as const;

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

  /** 曲线端点小圆点：单周期时线退化为点，靠它让位置可读 */
  const drawDots = (points: Point[], color: string, radius = 3): void => {
    ctx.fillStyle = color;
    for (const point of points) {
      ctx.beginPath();
      ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  const drawBand = (
    upper: Point[],
    lower: Point[],
    fill: string,
    stroke: string,
    dash: number[] = []
  ): void => {
    if (upper.length === 0 || lower.length === 0) return;
    ctx.beginPath();
    ctx.moveTo(upper[0].x, upper[0].y);
    for (const point of upper.slice(1)) ctx.lineTo(point.x, point.y);
    for (const point of [...lower].reverse()) ctx.lineTo(point.x, point.y);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1;
    ctx.setLineDash(dash);
    ctx.stroke();
    ctx.setLineDash([]);
  };

  // 主分位带：外层 p10~p90 紫色浅带，内层 p25~p75 青色深带
  drawBand(
    seriesPoints(stat => stat.p90),
    seriesPoints(stat => stat.p10),
    COLORS.outerFill,
    COLORS.outerStroke,
    [3, 3]
  );
  drawBand(
    seriesPoints(stat => stat.p75),
    seriesPoints(stat => stat.p25),
    COLORS.innerFill,
    COLORS.innerStroke
  );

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
      ctx.strokeStyle = COLORS.baseline;
      ctx.lineWidth = 1.6;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      upper.forEach((point, index) => (index === 0 ? ctx.moveTo(point.x, point.y) : ctx.lineTo(point.x, point.y)));
      for (const point of [...lower].reverse()) ctx.lineTo(point.x, point.y);
      ctx.closePath();
      ctx.stroke();
      ctx.setLineDash([]);
      drawDots([...upper, ...lower], COLORS.baseline, 2.5);
    }
  }

  // 中位线（实线加粗 + 端点圆点，与两条分位带明显区分）
  const medianPoints = seriesPoints(stat => stat.median);
  if (medianPoints.length > 0) {
    ctx.strokeStyle = COLORS.median;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    medianPoints.forEach((point, index) => (index === 0 ? ctx.moveTo(point.x, point.y) : ctx.lineTo(point.x, point.y)));
    ctx.stroke();
    drawDots(medianPoints, COLORS.median, 3);
  }

  // 实际走势（绿色虚线，缺失处断开；单周期时用圆点标出）
  if (props.actual.length > 0) {
    const actualPoints: Point[] = [];
    ctx.strokeStyle = COLORS.actual;
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 3]);
    ctx.beginPath();
    let started = false;
    props.actual.forEach((value, index) => {
      if (value === null) {
        started = false;
        return;
      }
      const x = xOf(props.horizons[index] ?? index);
      const y = yOf(value);
      actualPoints.push({ x, y });
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    });
    ctx.stroke();
    ctx.setLineDash([]);
    drawDots(actualPoints, COLORS.actual, 3.5);
  }

  // 图例：色带用「填充色块」，曲线用「同款线型」，避免只看颜色区分
  type LegendItem = {
    label: string;
    kind: 'band' | 'line';
    color: string;
    fill?: string;
    dash?: number[];
    width?: number;
  };
  const legend: LegendItem[] = [
    { label: 'p10~p90', kind: 'band', color: COLORS.outerStroke, fill: COLORS.outerFill, dash: [3, 3] },
    { label: 'p25~p75', kind: 'band', color: COLORS.innerStroke, fill: COLORS.innerFill },
    { label: '中位数', kind: 'line', color: COLORS.median, width: 2.5 },
  ];
  if (props.baseline) {
    legend.push({ label: '随机基线 p25~p75', kind: 'line', color: COLORS.baseline, width: 1.6, dash: [6, 4] });
  }
  if (props.actual.length > 0) {
    legend.push({ label: '实际走势', kind: 'line', color: COLORS.actual, width: 2, dash: [5, 3] });
  }

  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.font = '11px sans-serif';
  const legendRowHeight = 16;
  const legendRight = width - PADDING.right;
  let legendX = PADDING.left;
  let legendY = 12;

  for (const item of legend) {
    const textWidth = ctx.measureText(item.label).width;
    const itemWidth = 16 + 6 + textWidth + 14;
    if (legendX + itemWidth > legendRight && legendX > PADDING.left) {
      legendX = PADDING.left;
      legendY += legendRowHeight;
    }

    if (item.kind === 'band') {
      ctx.fillStyle = item.fill ?? item.color;
      ctx.fillRect(legendX, legendY - 4.5, 16, 9);
      ctx.strokeStyle = item.color;
      ctx.lineWidth = 1;
      ctx.setLineDash(item.dash ?? []);
      ctx.strokeRect(legendX + 0.5, legendY - 4, 15, 8);
      ctx.setLineDash([]);
    } else {
      ctx.strokeStyle = item.color;
      ctx.lineWidth = item.width ?? 2;
      ctx.setLineDash(item.dash ?? []);
      ctx.beginPath();
      ctx.moveTo(legendX, legendY);
      ctx.lineTo(legendX + 16, legendY);
      ctx.stroke();
      ctx.setLineDash([]);
      // 线型端点小点，呼应图中的端点标记
      ctx.fillStyle = item.color;
      ctx.beginPath();
      ctx.arc(legendX + 8, legendY, 2, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.fillStyle = 'rgba(107, 114, 128, 1)';
    ctx.fillText(item.label, legendX + 22, legendY);
    legendX += itemWidth;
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
