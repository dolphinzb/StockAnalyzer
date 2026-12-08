/**
 * K线图 Canvas 渲染 composable
 *
 * 功能：
 * - 蜡烛图绘制（开高低收）
 * - 成交量柱状图绘制
 * - 坐标轴绘制（价格轴、日期轴）
 * - 交易标注绘制（B/S/D）
 * - 蜡烛图形态标注绘制（看涨/看跌/转折）
 * - 鼠标拖动查看不同日期范围
 * - 鼠标滚轮缩放查看不同时间段
 * - 交易标注 + 形态标注悬停检测与 tooltip
 * - K线数据悬停tooltip（悬停某一交易日显示日期/开高低收/涨跌额/涨跌幅）
 * - requestAnimationFrame 节流重绘
 */

import { onUnmounted, ref, type Ref } from 'vue';
import type {
  IndicatorsConfig,
  IndicatorDisplayValue,
  KlineData,
  KlinePeriod,
  MaSeries,
  PatternDirection,
  PatternHit,
  SubIndicatorType,
  TradeRecord,
} from '../../shared/types';
import { DEFAULT_INDICATORS_CONFIG } from '../../shared/types';
import type { IndicatorBundle, RsiSeriesItem } from '../../shared/indicators';
import { getPricePrecision } from '../utils/formatPrice';
import { token } from '../utils/designTokens';

/** 绘制配置常量 */
const CHART_CONFIG = {
  /** 主图区域高度占比（无副图时与改造前一致） */
  CANDLE_AREA_RATIO: 0.7,
  /** 成交量区域高度占比（无副图时与改造前一致） */
  VOLUME_AREA_RATIO: 0.2,
  /** 价格轴宽度（像素） */
  PRICE_AXIS_WIDTH: 70,
  /** 日期轴高度（像素） */
  DATE_AXIS_HEIGHT: 30,
  /** 有副图时的区域权重：主图 / 成交量 / 每个副图 */
  MAIN_WEIGHT: 6,
  VOLUME_WEIGHT: 1.2,
  SUB_PANE_WEIGHT: 2.4,
  /** 副图固定 0~100 纵轴的参考线 */
  SUB_PANE_REFERENCES: [20, 50, 80],
  /** 蜡烛宽度（像素） */
  CANDLE_WIDTH: 7,
  /** 蜡烛间距（像素） */
  CANDLE_GAP: 3,
  /** 蜡烛总宽度（宽度+间距） */
  get CANDLE_STEP(): number { return this.CANDLE_WIDTH + this.CANDLE_GAP; },
  /** 上下内边距（像素） */
  PADDING_TOP: 20,
  PADDING_BOTTOM: 10,
  /** 交易标注字体大小 */
  MARKER_FONT_SIZE: 11,
  /** 买入标注颜色 */
  get COLOR_BUY(): string { return token('--color-buy'); },
  /** 卖出标注颜色 */
  get COLOR_SELL(): string { return token('--color-sell'); },
  /** 分红标注颜色 */
  get COLOR_DIVIDEND(): string { return token('--color-dividend'); },
  /** 涨（收盘>开盘）颜色 */
  get COLOR_UP(): string { return token('--color-profit'); },
  /** 跌（收盘<开盘）颜色 */
  get COLOR_DOWN(): string { return token('--color-loss'); },
  /** 平（收盘=开盘）颜色 */
  get COLOR_FLAT(): string { return token('--text-tertiary'); },
  /** 坐标轴和网格线颜色 */
  get COLOR_AXIS(): string { return token('--border-color'); },
  /** 坐标轴文字颜色 */
  get COLOR_AXIS_TEXT(): string { return token('--text-secondary'); },
  /** 成交量柱颜色（涨） */
  get COLOR_VOLUME_UP(): string { return token('--chart-volume-up'); },
  /** 成交量柱颜色（跌） */
  get COLOR_VOLUME_DOWN(): string { return token('--chart-volume-down'); },
  /** tooltip 背景颜色 */
  get COLOR_TOOLTIP_BG(): string { return token('--chart-tooltip-bg'); },
  /** tooltip 文字颜色 */
  get COLOR_TOOLTIP_TEXT(): string { return token('--chart-tooltip-text'); },
  /** K线数据tooltip锚点X钳制半宽（防止tooltip被容器左右边缘裁剪） */
  KLINE_TOOLTIP_HALF_WIDTH: 90,
  /** 形态标注 - 看涨（绿色信号色，置于蜡烛下方，远离 B 标注；不是涨跌色） */
  get COLOR_PATTERN_BULLISH(): string { return token('--color-success'); },
  /** 形态标注 - 看跌（红色信号色，置于蜡烛上方，远离 S/D 标注） */
  get COLOR_PATTERN_BEARISH(): string { return token('--color-danger'); },
  /** 形态标注 - 转折预警（琥珀色，置于蜡烛上方更高位置） */
  get COLOR_PATTERN_WARNING(): string { return token('--color-warning'); },
  /** 形态标注图元垂直半高（▲/▼/◆ 上下各约6px），用于边界钳制防止图元越出画布不可见 */
  PATTERN_GLYPH_HALF_HEIGHT: 6,
  /** 拖动灵敏度（鼠标移动1px对应的数据偏移量） */
  DRAG_SENSITIVITY: 1,
};

/** 图表纵向分区（主图、成交量、若干副图、日期轴） */
export interface ChartLayout {
  mainTop: number;
  mainHeight: number;
  volumeTop: number;
  volumeHeight: number;
  panes: Array<{ top: number; height: number }>;
  dateAxisTop: number;
}

/** 区间高亮（形态窗口 / 命中片段后续区间），用于相似性分析页 */
export interface ChartZone {
  /** 起始数据索引（含） */
  startIndex: number;
  /** 结束数据索引（含） */
  endIndex: number;
  /** 填充色（rgba 字符串），两种用途使用不同颜色 */
  fill: string;
  /** 边框色（可选） */
  stroke?: string;
}

/**
 * 按副图数量计算纵向布局。
 *
 * - 无副图：沿用改造前比例（主图 70%、成交量 20%、日期轴固定 30px）
 * - 有副图：日期轴固定 30px，其余高度按 6 : 1.2 : 2.4×N 权重分配
 */
export function computeLayout(height: number, subPaneCount: number): ChartLayout {
  const dateAxisTop = Math.max(0, height - CHART_CONFIG.DATE_AXIS_HEIGHT);
  const count = Math.max(0, Math.min(2, Math.floor(subPaneCount)));

  if (count === 0) {
    const mainBottom = height * CHART_CONFIG.CANDLE_AREA_RATIO;
    return {
      mainTop: CHART_CONFIG.PADDING_TOP,
      mainHeight: Math.max(0, mainBottom - CHART_CONFIG.PADDING_TOP),
      volumeTop: mainBottom,
      volumeHeight: height * CHART_CONFIG.VOLUME_AREA_RATIO,
      panes: [],
      dateAxisTop,
    };
  }

  const totalWeight = CHART_CONFIG.MAIN_WEIGHT + CHART_CONFIG.VOLUME_WEIGHT + count * CHART_CONFIG.SUB_PANE_WEIGHT;
  const unit = dateAxisTop / totalWeight;
  const mainBottom = unit * CHART_CONFIG.MAIN_WEIGHT;
  const volumeTop = mainBottom;
  const volumeHeight = unit * CHART_CONFIG.VOLUME_WEIGHT;
  const panes: Array<{ top: number; height: number }> = [];
  let top = volumeTop + volumeHeight;
  for (let i = 0; i < count; i++) {
    const paneHeight = unit * CHART_CONFIG.SUB_PANE_WEIGHT;
    panes.push({ top, height: paneHeight });
    top += paneHeight;
  }

  return {
    mainTop: CHART_CONFIG.PADDING_TOP,
    mainHeight: Math.max(0, mainBottom - CHART_CONFIG.PADDING_TOP),
    volumeTop,
    volumeHeight,
    panes,
    dateAxisTop,
  };
}

/** tooltip 信息 */
export interface TooltipInfo {
  /** 是否可见 */
  visible: boolean;
  /** X 坐标 */
  x: number;
  /** Y 坐标 */
  y: number;
  /** 交易类型 */
  tradeType: 'BUY' | 'SELL' | 'DIVIDEND' | '';
  /** 交易价格 */
  tradePrice: number;
  /** 交易数量 */
  tradeCount: number;
  /** 持仓数量 */
  holdingCount: number;
  /** 形态编码（命中形态标注时填充） */
  patternCode?: string;
  /** 形态中文名 */
  patternName?: string;
  /** 形态方向 */
  patternDirection?: PatternDirection;
  /** 形态信号强度 0~1 */
  patternStrength?: number;
  /**
   * 弹出方向：'top' 表示显示在标注上方，'bottom' 表示显示在标注下方。
   * 依据标注在画布中的纵向位置自动选择，避免 tooltip 被容器上/下边缘裁剪。
   */
  placement?: 'top' | 'bottom';
}

/** K线数据 tooltip 信息（悬停某一交易日时展示） */
export interface KlineTooltipInfo {
  /** 是否可见 */
  visible: boolean;
  /** 锚点 X 坐标（悬停蜡烛中心，经边界钳制） */
  x: number;
  /** 锚点 Y 坐标（鼠标 Y） */
  y: number;
  /** 弹出方向：'top' 显示在锚点上方，'bottom' 显示在锚点下方 */
  placement: 'top' | 'bottom';
  /** 交易日期 (YYYY-MM-DD) */
  date: string;
  /** 开盘价 */
  open: number;
  /** 收盘价 */
  close: number;
  /** 最高价 */
  high: number;
  /** 最低价 */
  low: number;
  /** 涨跌额（null 表示数据缺失，展示占位符；直接读取K线已存储字段，不前端计算） */
  changeAmount: number | null;
  /** 涨跌幅 %（null 表示数据缺失，展示占位符；直接读取K线已存储字段，不前端计算） */
  changePercent: number | null;
  /** 涨跌趋势（驱动着色：涨红/跌绿/平灰） */
  trend: 'up' | 'down' | 'flat';
  /** 可见主图叠加指标（MA/BOLL）在命中 K 线上的值；副图指标值不进 tooltip */
  indicatorValues: IndicatorDisplayValue[];
}

/**
 * K线图 Canvas 渲染 composable
 * @param canvasRef Canvas 元素引用
 * @returns 渲染控制方法和状态
 */
export function useKlineChart(canvasRef: Ref<HTMLCanvasElement | null>) {
  /** 当前偏移量（向左偏移的蜡烛数量，0表示最新数据在右侧） */
  const offsetX = ref(0);
  /** 缩放级别（1.0为默认，0.3-5.0范围） */
  const zoomLevel = ref(1.0);
  /** tooltip 信息 */
  const tooltipInfo = ref<TooltipInfo>({
    visible: false,
    x: 0,
    y: 0,
    tradeType: '',
    tradePrice: 0,
    tradeCount: 0,
    holdingCount: 0,
  });
  /** K线数据 tooltip 信息 */
  const klineTooltipInfo = ref<KlineTooltipInfo>({
    visible: false,
    x: 0,
    y: 0,
    placement: 'top',
    date: '',
    open: 0,
    close: 0,
    high: 0,
    low: 0,
    changeAmount: null,
    changePercent: null,
    trend: 'flat',
    indicatorValues: [],
  });

  /** 当前K线数据 */
  let klineData: KlineData[] = [];
  /** 当前K线周期（影响日期轴格式、交易标记归集与形态标记显隐） */
  let currentPeriod: KlinePeriod = 'd';
  /** 当前交易记录 */
  let tradeRecords: TradeRecord[] = [];
  /** 当前形态命中（来自 setPatternMarkers，独立于交易标注） */
  let patternHits: PatternHit[] = [];
  /** 当前区间高亮（来自 setZones，绘制在蜡烛图下层） */
  let zones: ChartZone[] = [];
  /** 拖动状态 */
  let isDragging = false;
  let dragStartX = 0;
  let dragStartOffset = 0;
  /** requestAnimationFrame ID */
  let rafId: number | null = null;
  /** 交易标注区域缓存（用于 tooltip 检测） */
  let markerAreas: { x: number; y: number; radius: number; record: TradeRecord }[] = [];
  /** 形态标注区域缓存（用于 tooltip 检测，独立于交易标注） */
  let patternMarkerAreas: { x: number; y: number; radius: number; hit: PatternHit }[] = [];
  /** 当前指标配置 */
  let indicatorConfig: IndicatorsConfig = JSON.parse(JSON.stringify(DEFAULT_INDICATORS_CONFIG)) as IndicatorsConfig;
  /** 当前指标序列（索引与 klineData 对齐） */
  let indicatorSeries: IndicatorBundle = emptyBundle();
  /** 图例取值索引：悬停 K 线优先，否则取可见窗口最后一根 */
  const legendIndex = ref(0);
  /** 各副图窗格顶部像素偏移（供图例定位） */
  const paneTops = ref<number[]>([]);
  /** 悬停命中的全局 K 线索引（未悬停为 null） */
  let hoveredIndex: number | null = null;

  function emptyBundle(): IndicatorBundle {
    return { subPanes: [], ma: [], boll: null, macd: null, kdj: null, rsi: [] };
  }

  /** 当前实际可绘制的副图（按配置顺序，过滤掉没有序列的项） */
  function activeSubPanes(): SubIndicatorType[] {
    return indicatorSeries.subPanes.filter((type) => {
      if (type === 'macd') return indicatorSeries.macd !== null;
      if (type === 'kdj') return indicatorSeries.kdj !== null;
      return indicatorSeries.rsi.length > 0;
    });
  }

  /**
   * 设置数据并触发重绘
   * @param klines K线数据
   * @param trades 交易记录
   * @param period K线周期（影响日期轴格式、交易标记归集与形态标记显隐）
   */
  function setData(klines: KlineData[], trades: TradeRecord[], period: KlinePeriod = 'd'): void {
    klineData = klines;
    tradeRecords = trades;
    currentPeriod = period;
    // 默认显示最新数据（offsetX=0 表示最新数据在右侧）
    offsetX.value = 0;
    // 重置缩放级别为默认值
    zoomLevel.value = 1.0;
    markerAreas = [];
    patternMarkerAreas = [];
    // 换数据/周期/复权后清空旧指标序列，避免旧序列参与绘制与 tooltip，直到调用方推送新序列
    indicatorSeries = emptyBundle();
    hoveredIndex = null;
    // 重置K线数据tooltip状态（含旧指标值）
    klineTooltipInfo.value = { ...klineTooltipInfo.value, visible: false, indicatorValues: [] };
    requestRedraw();
  }

  /** 设置指标配置与序列并触发重绘 */
  function setIndicators(config: IndicatorsConfig, series: IndicatorBundle): void {
    indicatorConfig = config;
    indicatorSeries = series;
    requestRedraw();
  }

  /** 兼容旧调用：只设置 MA 序列（形态扫描页等未迁移宿主） */
  function setMaSeries(series: MaSeries[]): void {
    indicatorConfig = JSON.parse(JSON.stringify(DEFAULT_INDICATORS_CONFIG)) as IndicatorsConfig;
    indicatorSeries = { ...emptyBundle(), ma: series };
    requestRedraw();
  }

  /**
   * 设置形态标注并触发重绘
   * - 与交易标注互不冲突：交易标注用 B/S/D 字母，形态标注用图形（▲/▼/◆）
   * - 位于不同的纵向位置避免视觉重叠
   * - @param hits 形态命中数组（PatternHit.code / startIndex / endIndex / direction / strength）
   */
  function setPatternMarkers(hits: PatternHit[]): void {
    patternHits = hits;
    patternMarkerAreas = [];
    requestRedraw();
  }

  /**
   * 清除形态标注
   */
  function clearPatternMarkers(): void {
    patternHits = [];
    patternMarkerAreas = [];
    requestRedraw();
  }

  /**
   * 设置区间高亮（形态窗口与后续区间）
   *
   * 只影响背景绘制，不改变蜡烛与标注的既有语义；索引越界部分会被裁剪。
   */
  function setZones(next: ChartZone[]): void {
    zones = next;
    requestRedraw();
  }

  /**
   * 请求重绘（使用 requestAnimationFrame 节流）
   */
  function requestRedraw(): void {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
    }
    rafId = requestAnimationFrame(() => {
      drawChart();
      rafId = null;
    });
  }

  /**
   * 计算当前可见窗口参数
   * - 绘制（drawChart）与悬停命中检测（checkKlineHit）共用，保证缩放/平移后不错位
   * - 对 offsetX 做与数据范围一致的 clamp
   * @returns 图表宽度、可见起始数据索引、可见K线数量、动态蜡烛步长
   */
  function getVisibleWindow(): {
    chartWidth: number;
    startIdx: number;
    visibleCount: number;
    dynamicCandleStep: number;
  } {
    const canvas = canvasRef.value;
    if (!canvas) {
      return { chartWidth: 0, startIdx: 0, visibleCount: 0, dynamicCandleStep: CHART_CONFIG.CANDLE_STEP };
    }

    const chartWidth = canvas.getBoundingClientRect().width - CHART_CONFIG.PRICE_AXIS_WIDTH;
    // 根据缩放级别计算实际可见数量：zoomLevel越大，可见数量越少（放大）
    const baseVisibleCount = Math.floor(chartWidth / CHART_CONFIG.CANDLE_STEP);
    const visibleCount = Math.max(5, Math.floor(baseVisibleCount / zoomLevel.value));
    const maxOffset = Math.max(0, klineData.length - visibleCount);
    const currentOffset = Math.min(Math.max(0, offsetX.value), maxOffset);

    // 可见起始数据索引（从右向左展示，最新数据在右侧）
    const startIdx = klineData.length - visibleCount - currentOffset;
    // 动态蜡烛步长（根据实际可见数量均分画布宽度）
    const dynamicCandleStep = chartWidth / visibleCount;

    return { chartWidth, startIdx, visibleCount, dynamicCandleStep };
  }

  /**
   * tooltip锚点X钳制：将锚点X限制在图表有效宽度内，防止tooltip被容器左右边缘裁剪
   * K线数据tooltip与交易/形态标注tooltip共用，保证两类tooltip水平定位策略一致
   * @param x 原始锚点X（蜡烛/标注中心）
   * @param chartWidth 图表区域宽度
   */
  function clampAnchorX(x: number, chartWidth: number): number {
    const halfWidth = CHART_CONFIG.KLINE_TOOLTIP_HALF_WIDTH;
    const maxX = Math.max(halfWidth, chartWidth - halfWidth);
    return Math.min(Math.max(x, halfWidth), maxX);
  }

  /**
   * 主绘制函数
   * 按顺序绘制：背景 → 坐标轴网格 → 蜡烛图 → 主图叠加指标 → 成交量 → 标注 → 副图 → 坐标轴文字
   */
  function drawChart(): void {
    const canvas = canvasRef.value;
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // 获取设备像素比，确保高清屏显示清晰
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    ctx.scale(dpr, dpr);

    const width = rect.width;
    const height = rect.height;

    // 清除画布
    ctx.clearRect(0, 0, width, height);

    // 无数据时显示提示
    if (klineData.length === 0) return;

    const chartWidth = width - CHART_CONFIG.PRICE_AXIS_WIDTH;
    const subPanes = activeSubPanes();
    const layout = computeLayout(height, subPanes.length);
    paneTops.value = subPanes.map((_, index) => layout.panes[index]?.top ?? 0);

    // 计算可见范围内的K线数据（根据缩放级别动态调整）
    const { startIdx, visibleCount, dynamicCandleStep } = getVisibleWindow();
    const endIdx = startIdx + visibleCount;
    const visibleStart = Math.max(0, startIdx);
    const visibleKlines = klineData.slice(visibleStart, endIdx);

    if (visibleKlines.length === 0) return;

    // 图例取值索引：悬停 K 线优先（且需在可见窗口内），否则取可见窗口最后一根
    const lastVisibleIndex = Math.min(klineData.length - 1, visibleStart + visibleKlines.length - 1);
    legendIndex.value = hoveredIndex !== null && hoveredIndex >= visibleStart && hoveredIndex <= lastVisibleIndex
      ? hoveredIndex
      : Math.max(0, lastVisibleIndex);

    // 价格范围：蜡烛高低价 + 可见主图叠加指标（MA/BOLL）值，避免线越出画布
    const candlePrices: number[] = [];
    for (const k of visibleKlines) {
      for (const price of [k.low, k.high]) {
        if (price != null && Number.isFinite(price)) candlePrices.push(price);
      }
    }

    const overlayValues: number[] = [];
    for (const series of indicatorSeries.ma) {
      if (!series.visible) continue;
      for (let i = visibleStart; i < endIdx; i++) {
        const value = series.values[i];
        if (value != null && Number.isFinite(value)) overlayValues.push(value);
      }
    }
    if (indicatorSeries.boll) {
      for (let i = visibleStart; i < endIdx; i++) {
        for (const value of [indicatorSeries.boll.upper[i], indicatorSeries.boll.mid[i], indicatorSeries.boll.lower[i]]) {
          if (value != null && Number.isFinite(value)) overlayValues.push(value);
        }
      }
    }

    // 蜡烛无有效价格但存在有效叠加指标时，价格轴仍由指标决定；两者皆无则退化为 0 避免 Infinity/NaN
    if (candlePrices.length === 0 && overlayValues.length === 0) candlePrices.push(0, 0);
    const priceMin = Math.min(...candlePrices, ...overlayValues);
    const priceMax = Math.max(...candlePrices, ...overlayValues);
    const priceRange = priceMax - priceMin || 1;
    const pricePadding = priceRange * 0.05; // 上下留5%空白
    const adjustedPriceMin = priceMin - pricePadding;
    const adjustedPriceMax = priceMax + pricePadding;
    const adjustedPriceRange = adjustedPriceMax - adjustedPriceMin;

    // 计算成交量范围
    const volumeMax = Math.max(...visibleKlines.map(k => k.volume ?? 0)) || 1;

    // 绘制坐标轴网格线
    drawGrid(ctx, chartWidth, layout);

    // 绘制区间高亮（背景层，位于蜡烛图之下）
    drawZones(ctx, visibleStart, visibleKlines.length, chartWidth, layout, dynamicCandleStep);

    // 绘制蜡烛图（使用动态步长）
    drawCandles(ctx, visibleKlines, layout.mainHeight, adjustedPriceMin, adjustedPriceRange, dynamicCandleStep);

    // 绘制 MA 均线与 BOLL（叠加在蜡烛之上，位于成交量之前）
    for (const series of indicatorSeries.ma) {
      if (!series.visible) continue;
      drawMaLine(ctx, series, visibleStart, visibleKlines.length, layout.mainHeight, adjustedPriceMin, adjustedPriceRange, dynamicCandleStep);
    }
    if (indicatorSeries.boll) {
      drawBollLines(ctx, visibleStart, visibleKlines.length, layout.mainHeight, adjustedPriceMin, adjustedPriceRange, dynamicCandleStep);
    }

    // 绘制成交量柱状图（使用动态步长）
    drawVolume(ctx, visibleKlines, layout.volumeTop, layout.volumeHeight, volumeMax, dynamicCandleStep);

    // 绘制交易标注（使用动态步长；传入窗口起始索引用于周/月线归集判断）
    drawTradeMarkers(ctx, visibleKlines, visibleStart, layout.mainHeight, adjustedPriceMin, adjustedPriceRange, dynamicCandleStep);

    // 绘制形态标注（独立图层，使用与交易标注不同的图形与纵向偏移，避免视觉冲突）
    drawPatternMarkers(ctx, visibleKlines, visibleStart, layout.mainHeight, adjustedPriceMin, adjustedPriceRange, dynamicCandleStep);

    // 绘制副图指标
    const subPaneRanges = subPanes.map(type => paneRangeOf(type, visibleStart, visibleKlines.length));
    drawSubPanes(ctx, subPanes, visibleStart, visibleKlines.length, layout, chartWidth, dynamicCandleStep, subPaneRanges);

    // 绘制坐标轴文字（使用动态步长）
    drawAxisLabels(ctx, visibleKlines, chartWidth, height, layout, adjustedPriceMax, adjustedPriceRange, volumeMax, dynamicCandleStep, subPanes, subPaneRanges);
  }

  /**
   * 绘制坐标轴网格线与区域分隔线
   */
  function drawGrid(
    ctx: CanvasRenderingContext2D,
    chartWidth: number,
    layout: ChartLayout
  ): void {
    ctx.strokeStyle = CHART_CONFIG.COLOR_AXIS;
    ctx.lineWidth = 0.5;

    // 主图区域水平网格线（5条）
    for (let i = 0; i <= 4; i++) {
      const y = CHART_CONFIG.PADDING_TOP + (layout.mainHeight * i) / 4;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(chartWidth, y);
      ctx.stroke();
    }

    // 主图 / 成交量 / 每个副图 / 日期轴的分隔线
    const dividers = [layout.volumeTop, ...layout.panes.map(pane => pane.top), layout.dateAxisTop];
    for (const y of dividers) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(chartWidth, y);
      ctx.stroke();
    }
  }

  /**
   * 绘制区间高亮背景
   *
   * 仅覆盖当前可见范围，越界索引自动裁剪；主图与成交量区各画一段，
   * 便于在缩放/平移后仍能看出「哪一段是形态窗口」。
   */
  function drawZones(
    ctx: CanvasRenderingContext2D,
    visibleStart: number,
    visibleCount: number,
    chartWidth: number,
    layout: ChartLayout,
    step: number
  ): void {
    if (zones.length === 0 || visibleCount <= 0) {
      return;
    }
    const visibleEnd = visibleStart + visibleCount - 1;

    for (const zone of zones) {
      const start = Math.max(zone.startIndex, visibleStart);
      const end = Math.min(zone.endIndex, visibleEnd);
      if (end < start) {
        continue;
      }
      const x = (start - visibleStart) * step;
      const width = Math.min(chartWidth - x, (end - start + 1) * step);
      if (width <= 0) {
        continue;
      }

      ctx.fillStyle = zone.fill;
      ctx.fillRect(x, CHART_CONFIG.PADDING_TOP, width, layout.mainHeight);
      ctx.fillRect(x, layout.volumeTop, width, layout.volumeHeight);

      if (zone.stroke) {
        ctx.strokeStyle = zone.stroke;
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, CHART_CONFIG.PADDING_TOP + 0.5, width - 1, layout.mainHeight - 1);
      }
    }
  }

  /**
   * 绘制蜡烛图
   * @param dynamicCandleStep 动态蜡烛步长（根据缩放级别计算）
   */
  function drawCandles(
    ctx: CanvasRenderingContext2D,
    visibleKlines: KlineData[],
    candleAreaHeight: number,
    priceMin: number,
    priceRange: number,
    dynamicCandleStep: number
  ): void {
    // 根据动态步长计算蜡烛宽度（保持7:3比例）
    const dynamicCandleWidth = dynamicCandleStep * 0.7;

    for (let i = 0; i < visibleKlines.length; i++) {
      const kline = visibleKlines[i];
      const x = i * dynamicCandleStep + dynamicCandleStep / 2;
      const open = kline.open ?? 0;
      const close = kline.close ?? 0;
      const high = kline.high ?? 0;
      const low = kline.low ?? 0;

      // 判断涨跌
      const isUp = close >= open;
      const color = isUp ? CHART_CONFIG.COLOR_UP : CHART_CONFIG.COLOR_DOWN;

      // 计算Y坐标（价格越高Y越小）
      const openY = CHART_CONFIG.PADDING_TOP + ((adjustedMax(priceMin, priceRange) - open) / priceRange) * candleAreaHeight;
      const closeY = CHART_CONFIG.PADDING_TOP + ((adjustedMax(priceMin, priceRange) - close) / priceRange) * candleAreaHeight;
      const highY = CHART_CONFIG.PADDING_TOP + ((adjustedMax(priceMin, priceRange) - high) / priceRange) * candleAreaHeight;
      const lowY = CHART_CONFIG.PADDING_TOP + ((adjustedMax(priceMin, priceRange) - low) / priceRange) * candleAreaHeight;

      // 绘制上下影线
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, highY);
      ctx.lineTo(x, lowY);
      ctx.stroke();

      // 绘制蜡烛实体
      const bodyTop = Math.min(openY, closeY);
      const bodyHeight = Math.max(Math.abs(closeY - openY), 1); // 最小1像素
      ctx.fillStyle = isUp ? color : color;
      ctx.strokeStyle = color;

      if (isUp) {
        // 涨：空心或实心（A股习惯实心红）
        ctx.fillRect(x - dynamicCandleWidth / 2, bodyTop, dynamicCandleWidth, bodyHeight);
      } else {
        // 跌：实心绿
        ctx.fillRect(x - dynamicCandleWidth / 2, bodyTop, dynamicCandleWidth, bodyHeight);
      }
    }
  }

  /**
   * 辅助函数：计算价格Y坐标的基准值
   */
  function adjustedMax(priceMin: number, _priceRange: number): number {
    // 返回价格最大值（用于 Y 坐标计算：priceMax - price 得到偏移量）
    return priceMin + _priceRange;
  }

  /** 绘制单条 MA 均线：遇 null/非有限值断笔，不连线 */
  function drawMaLine(
    ctx: CanvasRenderingContext2D,
    series: MaSeries,
    startIdx: number,
    visibleCount: number,
    candleAreaHeight: number,
    priceMin: number,
    priceRange: number,
    dynamicCandleStep: number
  ): void {
    ctx.strokeStyle = series.color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let penDown = false;
    for (let i = 0; i < visibleCount; i++) {
      const value = series.values[startIdx + i];
      if (value == null || !Number.isFinite(value)) { penDown = false; continue; }
      const x = i * dynamicCandleStep + dynamicCandleStep / 2;
      const y = CHART_CONFIG.PADDING_TOP + ((adjustedMax(priceMin, priceRange) - value) / priceRange) * candleAreaHeight;
      if (penDown) ctx.lineTo(x, y);
      else { ctx.moveTo(x, y); penDown = true; }
    }
    ctx.stroke();
  }

  /** 十六进制颜色转 rgba，用于带宽填充 */
  function withAlpha(color: string, alpha: number): string {
    const match = /^#([0-9a-fA-F]{6})$/.exec(color);
    if (!match) return color;
    const value = parseInt(match[1], 16);
    return `rgba(${(value >> 16) & 0xff}, ${(value >> 8) & 0xff}, ${value & 0xff}, ${alpha})`;
  }

  /** 绘制 BOLL：上下轨填充带 + 三条轨道线 */
  function drawBollLines(
    ctx: CanvasRenderingContext2D,
    startIdx: number,
    visibleCount: number,
    mainHeight: number,
    priceMin: number,
    priceRange: number,
    dynamicCandleStep: number
  ): void {
    const boll = indicatorSeries.boll;
    if (!boll) return;

    const toY = (value: number): number =>
      CHART_CONFIG.PADDING_TOP + ((adjustedMax(priceMin, priceRange) - value) / priceRange) * mainHeight;
    const toX = (index: number): number => index * dynamicCandleStep + dynamicCandleStep / 2;

    // 填充带：先沿上轨正向，再沿下轨反向
    const upperPoints: Array<{ x: number; y: number }> = [];
    const lowerPoints: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < visibleCount; i++) {
      const index = startIdx + i;
      const upper = boll.upper[index];
      const lower = boll.lower[index];
      if (upper == null || lower == null || !Number.isFinite(upper) || !Number.isFinite(lower)) continue;
      upperPoints.push({ x: toX(i), y: toY(upper) });
      lowerPoints.push({ x: toX(i), y: toY(lower) });
    }

    const { mid: midColor, band: bandColor } = indicatorConfig.boll.colors;
    if (upperPoints.length > 1) {
      ctx.fillStyle = withAlpha(bandColor, 0.08);
      ctx.beginPath();
      ctx.moveTo(upperPoints[0].x, upperPoints[0].y);
      for (const point of upperPoints.slice(1)) ctx.lineTo(point.x, point.y);
      for (const point of lowerPoints.slice().reverse()) ctx.lineTo(point.x, point.y);
      ctx.closePath();
      ctx.fill();
    }

    const stroke = (values: Array<number | null>, color: string, width: number): void => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      let penDown = false;
      for (let i = 0; i < visibleCount; i++) {
        const value = values[startIdx + i];
        if (value == null || !Number.isFinite(value)) { penDown = false; continue; }
        const x = toX(i);
        const y = toY(value);
        if (penDown) ctx.lineTo(x, y);
        else { ctx.moveTo(x, y); penDown = true; }
      }
      ctx.stroke();
    };

    stroke(boll.upper, bandColor, 1);
    stroke(boll.lower, bandColor, 1);
    stroke(boll.mid, midColor, 1.5);
  }

  /** 在副图窗格内绘制一组折线，遇 null 断笔 */
  function strokePaneSeries(
    ctx: CanvasRenderingContext2D,
    values: ReadonlyArray<number | null>,
    startIdx: number,
    visibleCount: number,
    dynamicCandleStep: number,
    region: { top: number; height: number },
    min: number,
    max: number,
    color: string,
    lineWidth = 1.2
  ): boolean {
    const range = max - min || 1;
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    let penDown = false;
    let drawn = false;
    for (let i = 0; i < visibleCount; i++) {
      const value = values[startIdx + i];
      if (value == null || !Number.isFinite(value)) { penDown = false; continue; }
      const ratio = (max - value) / range;
      const x = i * dynamicCandleStep + dynamicCandleStep / 2;
      const y = region.top + ratio * region.height;
      if (penDown) ctx.lineTo(x, y);
      else { ctx.moveTo(x, y); penDown = true; }
      drawn = true;
    }
    ctx.stroke();
    return drawn;
  }

  /** 副图纵轴范围：MACD 以 0 为基准对称，KDJ/RSI 固定 0~100 */
  function paneRangeOf(
    type: SubIndicatorType,
    startIdx: number,
    visibleCount: number
  ): { min: number; max: number } {
    if (type !== 'macd' || !indicatorSeries.macd) return { min: 0, max: 100 };

    const { dif, dea, hist } = indicatorSeries.macd;
    let maxAbs = 0;
    for (let i = 0; i < visibleCount; i++) {
      const index = startIdx + i;
      for (const value of [dif[index], dea[index], hist[index]]) {
        if (value != null && Number.isFinite(value)) maxAbs = Math.max(maxAbs, Math.abs(value));
      }
    }
    const bound = maxAbs > 0 ? maxAbs * 1.1 : 1;
    return { min: -bound, max: bound };
  }

  /** 绘制副图窗格（按配置顺序） */
  function drawSubPanes(
    ctx: CanvasRenderingContext2D,
    subPanes: SubIndicatorType[],
    startIdx: number,
    visibleCount: number,
    layout: ChartLayout,
    chartWidth: number,
    dynamicCandleStep: number,
    ranges: Array<{ min: number; max: number }>
  ): void {
    subPanes.forEach((type, index) => {
      const region = layout.panes[index];
      if (!region) return;

      if (type === 'macd' && indicatorSeries.macd) {
        drawMacdPane(ctx, region, startIdx, visibleCount, chartWidth, dynamicCandleStep, ranges[index]);
        return;
      }
      if (type === 'kdj' && indicatorSeries.kdj) {
        drawOscillatorPane(
          ctx,
          region,
          startIdx,
          visibleCount,
          chartWidth,
          dynamicCandleStep,
          [
            { values: indicatorSeries.kdj.k, color: indicatorConfig.kdj.colors.k },
            { values: indicatorSeries.kdj.d, color: indicatorConfig.kdj.colors.d },
            { values: indicatorSeries.kdj.j, color: indicatorConfig.kdj.colors.j },
          ],
        );
        return;
      }
      if (type === 'rsi' && indicatorSeries.rsi.length > 0) {
        drawOscillatorPane(
          ctx,
          region,
          startIdx,
          visibleCount,
          chartWidth,
          dynamicCandleStep,
          indicatorSeries.rsi.map((item: RsiSeriesItem) => ({ values: item.values, color: item.color })),
        );
      }
    });
  }

  /** MACD 窗格：0 轴、正负分色柱、DIF/DEA 两线 */
  function drawMacdPane(
    ctx: CanvasRenderingContext2D,
    region: { top: number; height: number },
    startIdx: number,
    visibleCount: number,
    chartWidth: number,
    dynamicCandleStep: number,
    range: { min: number; max: number }
  ): void {
    const macd = indicatorSeries.macd;
    if (!macd) return;

    const { min, max } = range;
    const toY = (value: number): number => region.top + ((max - value) / (max - min)) * region.height;
    const zeroY = toY(0);

    // 0 轴
    ctx.strokeStyle = CHART_CONFIG.COLOR_AXIS;
    ctx.lineWidth = 0.5;
    ctx.beginPath();
    ctx.moveTo(0, zeroY);
    ctx.lineTo(chartWidth, zeroY);
    ctx.stroke();

    // HIST 柱
    const barWidth = dynamicCandleStep * 0.6;
    const { histUp, histDown, dif, dea } = indicatorConfig.macd.colors;
    for (let i = 0; i < visibleCount; i++) {
      const value = macd.hist[startIdx + i];
      if (value == null || !Number.isFinite(value)) continue;
      const x = i * dynamicCandleStep + dynamicCandleStep / 2;
      const y = toY(value);
      ctx.fillStyle = value >= 0 ? histUp : histDown;
      ctx.fillRect(x - barWidth / 2, Math.min(y, zeroY), barWidth, Math.max(1, Math.abs(zeroY - y)));
    }

    const drawnDif = strokePaneSeries(ctx, macd.dif, startIdx, visibleCount, dynamicCandleStep, region, min, max, dif);
    const drawnDea = strokePaneSeries(ctx, macd.dea, startIdx, visibleCount, dynamicCandleStep, region, min, max, dea);

    if (!drawnDif && !drawnDea) drawPanePlaceholder(ctx, region);
  }

  /** KDJ / RSI 窗格：固定 0~100 纵轴与 20/50/80 参考线 */
  function drawOscillatorPane(
    ctx: CanvasRenderingContext2D,
    region: { top: number; height: number },
    startIdx: number,
    visibleCount: number,
    chartWidth: number,
    dynamicCandleStep: number,
    lines: Array<{ values: ReadonlyArray<number | null>; color: string }>
  ): void {
    const toY = (value: number): number => region.top + ((100 - value) / 100) * region.height;

    ctx.strokeStyle = CHART_CONFIG.COLOR_AXIS;
    ctx.lineWidth = 0.5;
    ctx.setLineDash([3, 3]);
    for (const reference of CHART_CONFIG.SUB_PANE_REFERENCES) {
      const y = toY(reference);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(chartWidth, y);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // 裁剪到窗格内：KDJ 的 J 值可能超出 0~100，避免溢出到相邻窗格
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, region.top, chartWidth, region.height);
    ctx.clip();

    let drawn = false;
    for (const line of lines) {
      const result = strokePaneSeries(ctx, line.values, startIdx, visibleCount, dynamicCandleStep, region, 0, 100, line.color);
      drawn = drawn || result;
    }

    ctx.restore();

    if (!drawn) drawPanePlaceholder(ctx, region);
  }

  /** 副图无有效值时的占位提示 */
  function drawPanePlaceholder(
    ctx: CanvasRenderingContext2D,
    region: { top: number; height: number }
  ): void {
    ctx.save();
    ctx.fillStyle = CHART_CONFIG.COLOR_AXIS_TEXT;
    ctx.font = '11px monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('—', 8, region.top + region.height / 2);
    ctx.restore();
  }

  /**
   * 绘制成交量柱状图
   * @param dynamicCandleStep 动态蜡烛步长（根据缩放级别计算）
   */
  function drawVolume(
    ctx: CanvasRenderingContext2D,
    visibleKlines: KlineData[],
    volumeAreaTop: number,
    volumeAreaHeight: number,
    volumeMax: number,
    dynamicCandleStep: number
  ): void {
    // 根据动态步长计算蜡烛宽度（保持7:3比例）
    const dynamicCandleWidth = dynamicCandleStep * 0.7;

    for (let i = 0; i < visibleKlines.length; i++) {
      const kline = visibleKlines[i];
      const x = i * dynamicCandleStep + dynamicCandleStep / 2;
      const volume = kline.volume ?? 0;
      const isUp = (kline.close ?? 0) >= (kline.open ?? 0);

      // 计算成交量柱高度
      const barHeight = (volume / volumeMax) * (volumeAreaHeight - 10);
      const barY = volumeAreaTop + volumeAreaHeight - barHeight - 5;

      ctx.fillStyle = isUp ? CHART_CONFIG.COLOR_VOLUME_UP : CHART_CONFIG.COLOR_VOLUME_DOWN;
      ctx.fillRect(x - dynamicCandleWidth / 2, barY, dynamicCandleWidth, barHeight);
    }
  }

  /**
   * 解析交易记录在当前周期下应归属的K线索引（全局序列下标）
   * - 日线：交易日期与K线日期完全相等
   * - 周线/月线：取第一根 tradeDate >= 交易日的K线（即该笔交易所属周/月的最后一根）
   * @param tradeDate 交易日期 (YYYY-MM-DD)
   * @returns 全局K线索引；无法归属时返回 -1
   */
  function resolveTradeKlineIndex(tradeDate: string): number {
    if (currentPeriod === 'd') {
      return klineData.findIndex(k => k.tradeDate === tradeDate);
    }
    return klineData.findIndex(k => k.tradeDate >= tradeDate);
  }

  /**
   * 绘制交易标注（B/S/D）
   * 在K线蜡烛图对应日期位置叠加绘制交易点标记
   * 周线/月线视图下，同一根K线可能归集多笔交易，同类型标记只绘制一次
   * @param startIdx 可见窗口第一根K线在全局序列中的下标
   * @param dynamicCandleStep 动态蜡烛步长（根据缩放级别计算）
   */
  function drawTradeMarkers(
    ctx: CanvasRenderingContext2D,
    visibleKlines: KlineData[],
    startIdx: number,
    candleAreaHeight: number,
    priceMin: number,
    priceRange: number,
    dynamicCandleStep: number
  ): void {
    markerAreas = []; // 重置标注区域缓存
    const drawnMarkerKeys = new Set<string>(); // 同柱同类型标记去重

    for (const record of tradeRecords) {
      // 解析该笔交易在当前周期下归属的K线（周/月线归集到所属周期的最后一根）
      const globalIndex = resolveTradeKlineIndex(record.tradeDate);
      if (globalIndex === -1) continue;
      const klineIndex = globalIndex - startIdx;
      if (klineIndex < 0 || klineIndex >= visibleKlines.length) continue; // 不在可见窗口内

      // 同一根K线上的同类型标记只绘制一次，避免多笔交易完全重叠
      const markerKey = `${klineIndex}:${record.tradeType}`;
      if (drawnMarkerKeys.has(markerKey)) continue;
      drawnMarkerKeys.add(markerKey);

      const kline = visibleKlines[klineIndex];
      const x = klineIndex * dynamicCandleStep + dynamicCandleStep / 2;
      const high = kline.high ?? 0;
      const low = kline.low ?? 0;

      // 根据交易类型确定标注位置和颜色
      let y: number;
      let color: string;
      let label: string;

      switch (record.tradeType) {
        case 'BUY':
          // 买入标注在K线下方
          y = CHART_CONFIG.PADDING_TOP + ((adjustedMax(priceMin, priceRange) - low) / priceRange) * candleAreaHeight + 15;
          color = CHART_CONFIG.COLOR_BUY;
          label = 'B';
          break;
        case 'SELL':
          // 卖出标注在K线上方
          y = CHART_CONFIG.PADDING_TOP + ((adjustedMax(priceMin, priceRange) - high) / priceRange) * candleAreaHeight - 15;
          color = CHART_CONFIG.COLOR_SELL;
          label = 'S';
          break;
        case 'DIVIDEND':
          // 分红标注在K线上方
          y = CHART_CONFIG.PADDING_TOP + ((adjustedMax(priceMin, priceRange) - high) / priceRange) * candleAreaHeight - 30;
          color = CHART_CONFIG.COLOR_DIVIDEND;
          label = 'D';
          break;
        default:
          continue;
      }

      // 绘制标注字母（B/S/D）
      ctx.font = `bold ${CHART_CONFIG.MARKER_FONT_SIZE + 2}px Arial`;
      ctx.fillStyle = color;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x, y);

      // 缓存标注区域（用于 tooltip 检测）
      markerAreas.push({
        x,
        y,
        radius: 10, // 字母检测区域
        record,
      });
    }
  }

  /**
   * 绘制蜡烛图形态标注（独立图层，与交易标注不冲突）
   * - bullish: 绿色 ▲（向上三角），置于蜡烛下方 BUY 标注下方 +30 像素
   * - bearish: 红色 ▼（向下三角），置于蜡烛上方 SELL 标注上方 -45 像素
   * - warning: 琥珀色 ◆（菱形），置于蜡烛上方更高位置 -60 像素
   * - 纵向位置经边界钳制：股价处于可见区间高位/低位时，固定偏移会把图元推出画布
   *   （如高位看跌标记基准Y为负，三角形被裁剪不可见），钳制后图元始终完整可见
   * - 仅绘制 hit.endIndex 落在当前可见 K 线范围内的命中
   * - 同时填充 patternMarkerAreas 用于悬停 tooltip（与绘制位置一致）
   *
   * @param startIdx 可见范围内第一根 K 线在 klineData 中的索引
   */
  function drawPatternMarkers(
    ctx: CanvasRenderingContext2D,
    visibleKlines: KlineData[],
    startIdx: number,
    candleAreaHeight: number,
    priceMin: number,
    priceRange: number,
    dynamicCandleStep: number
  ): void {
    patternMarkerAreas = [];

    // 形态识别以日线序列为前提，周线/月线视图下不渲染形态标记（避免索引错位误标）
    if (currentPeriod !== 'd') return;

    if (patternHits.length === 0 || visibleKlines.length === 0) return;

    const priceMax = priceMin + priceRange;
    const endIdx = startIdx + visibleKlines.length;

    // 相同 endIndex 可能有多条命中（不同形态），按方向分组绘制避免重叠
    // 这里使用简单的 Y 偏移累加：bullish 累加正方向，bearish/warning 累加负方向
    const offsetByEndIndex = new Map<number, number>();

    // 蜡烛图区域上下边界：形态图元钳制范围，保证任何股价位置下图元完整可见
    const areaTop = CHART_CONFIG.PADDING_TOP;
    const areaBottom = CHART_CONFIG.PADDING_TOP + candleAreaHeight;
    const minY = areaTop + CHART_CONFIG.PATTERN_GLYPH_HALF_HEIGHT;
    const maxY = areaBottom - CHART_CONFIG.PATTERN_GLYPH_HALF_HEIGHT;

    for (const hit of patternHits) {
      // 仅绘制当前可见范围内的形态
      if (hit.endIndex < startIdx || hit.endIndex >= endIdx) continue;

      const visibleIdx = hit.endIndex - startIdx;
      const kline = visibleKlines[visibleIdx];
      const x = visibleIdx * dynamicCandleStep + dynamicCandleStep / 2;
      const high = kline.high ?? 0;
      const low = kline.low ?? 0;

      // 计算 baseY 与颜色（基于方向）
      let baseY: number;
      let color: string;
      switch (hit.direction) {
        case 'bullish':
          // 置于蜡烛下方（远离 BUY 的 +15，使用 +30）
          baseY = CHART_CONFIG.PADDING_TOP + ((priceMax - low) / priceRange) * candleAreaHeight + 30;
          color = CHART_CONFIG.COLOR_PATTERN_BULLISH;
          break;
        case 'bearish':
          // 置于蜡烛上方（远离 SELL 的 -15 与 DIVIDEND 的 -30，使用 -45）
          baseY = CHART_CONFIG.PADDING_TOP + ((priceMax - high) / priceRange) * candleAreaHeight - 45;
          color = CHART_CONFIG.COLOR_PATTERN_BEARISH;
          break;
        case 'warning':
        default:
          // 转折预警置于更高位置（-60）
          baseY = CHART_CONFIG.PADDING_TOP + ((priceMax - high) / priceRange) * candleAreaHeight - 60;
          color = CHART_CONFIG.COLOR_PATTERN_WARNING;
          break;
      }

      // 同一 endIndex 多条命中时按方向错开纵向位置
      const stackOffset = offsetByEndIndex.get(hit.endIndex) ?? 0;
      const stackDir = hit.direction === 'bullish' ? 1 : -1;
      const rawY = baseY + stackDir * stackOffset * 12;
      offsetByEndIndex.set(hit.endIndex, stackOffset + 1);

      // 边界钳制：股价处于可见区间高位时，看跌/转折标记的固定上偏移会把图元推出画布顶部
      // （如基准Y为负，三角形被裁剪不可见）；处于低位时看涨标记同理被推出底部。
      // 钳制后图元完整落在蜡烛图区域内，tooltip 命中区域与绘制位置保持一致
      const y = Math.min(Math.max(rawY, minY), maxY);

      // 绘制形态图形
      drawPatternGlyph(ctx, x, y, hit.direction, color);

      // 缓存标注区域（用于悬停 tooltip，半径 10 与交易标注一致）
      patternMarkerAreas.push({
        x,
        y,
        radius: 10,
        hit,
      });
    }
  }

  /**
   * 绘制形态图元（▲ 看涨 / ▼ 看跌 / ◆ 转折）
   * @param x 中心 X 坐标
   * @param y 中心 Y 坐标
   * @param direction 形态方向（决定图元形状）
   * @param color 填充颜色
   */
  function drawPatternGlyph(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    direction: PatternDirection,
    color: string
  ): void {
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;

    if (direction === 'bullish') {
      // 向上三角 ▲（高 10，底宽 10）
      ctx.beginPath();
      ctx.moveTo(x, y - 6);
      ctx.lineTo(x - 5, y + 4);
      ctx.lineTo(x + 5, y + 4);
      ctx.closePath();
      ctx.fill();
    } else if (direction === 'bearish') {
      // 向下三角 ▼
      ctx.beginPath();
      ctx.moveTo(x, y + 6);
      ctx.lineTo(x - 5, y - 4);
      ctx.lineTo(x + 5, y - 4);
      ctx.closePath();
      ctx.fill();
    } else {
      // 菱形 ◆（转折预警）
      ctx.beginPath();
      ctx.moveTo(x, y - 6);
      ctx.lineTo(x + 6, y);
      ctx.lineTo(x, y + 6);
      ctx.lineTo(x - 6, y);
      ctx.closePath();
      ctx.fill();
    }
  }

  /**
   * 绘制坐标轴文字（价格轴、成交量轴、副图纵轴、日期轴）
   */
  function drawAxisLabels(
    ctx: CanvasRenderingContext2D,
    visibleKlines: KlineData[],
    chartWidth: number,
    _height: number,
    layout: ChartLayout,
    priceMax: number,
    priceRange: number,
    volumeMax: number,
    dynamicCandleStep: number,
    subPanes: SubIndicatorType[],
    ranges: Array<{ min: number; max: number }>
  ): void {
    ctx.fillStyle = CHART_CONFIG.COLOR_AXIS_TEXT;
    ctx.font = '11px monospace';

    // 价格轴标签精度与证券类型一致（基金3位小数，股票2位小数），与tooltip精度统一
    const pricePrecision = getPricePrecision(visibleKlines[0].stockCode);

    // 价格轴标签（右侧）
    ctx.textAlign = 'left';
    for (let i = 0; i <= 4; i++) {
      const price = priceMax - (priceRange * i) / 4;
      const y = CHART_CONFIG.PADDING_TOP + (layout.mainHeight * i) / 4;
      ctx.fillText(price.toFixed(pricePrecision), chartWidth + 5, y + 4);
    }

    // 成交量轴标签
    ctx.fillText(formatVolume(volumeMax), chartWidth + 5, layout.volumeTop + 12);
    ctx.fillText('0', chartWidth + 5, layout.volumeTop + layout.volumeHeight - 5);

    // 副图纵轴刻度（与绘制共用同一范围）
    subPanes.forEach((type, index) => {
      const region = layout.panes[index];
      const range = ranges[index];
      if (!region || !range) return;
      if (type === 'macd') {
        ctx.fillText(range.max.toFixed(2), chartWidth + 5, region.top + 10);
        ctx.fillText('0', chartWidth + 5, region.top + region.height / 2 + 4);
        ctx.fillText(range.min.toFixed(2), chartWidth + 5, region.top + region.height - 4);
        return;
      }
      ctx.fillText('100', chartWidth + 5, region.top + 10);
      ctx.fillText('50', chartWidth + 5, region.top + region.height / 2 + 4);
      ctx.fillText('0', chartWidth + 5, region.top + region.height - 4);
    });

    // 日期轴标签（底部，每隔若干条显示一个日期）
    ctx.textAlign = 'center';
    const dateStep = Math.max(1, Math.floor(visibleKlines.length / 8)); // 大约显示8个日期
    for (let i = 0; i < visibleKlines.length; i += dateStep) {
      const x = i * dynamicCandleStep + dynamicCandleStep / 2;
      const dateStr = visibleKlines[i].tradeDate;
      // 日期轴格式随周期变化：月线 YYYY-MM，日线/周线 MM-DD
      const formatted = currentPeriod === 'm'
        ? (dateStr.length >= 7 ? dateStr.slice(0, 7) : dateStr)
        : (dateStr.length >= 10 ? dateStr.slice(5, 10) : dateStr);
      ctx.fillText(formatted, x, layout.dateAxisTop + 18);
    }
  }

  /**
   * 格式化成交量显示
   * @param volume 成交量
   * @returns 格式化后的字符串
   */
  function formatVolume(volume: number): string {
    if (volume >= 100000000) {
      return (volume / 100000000).toFixed(1) + '亿';
    }
    if (volume >= 10000) {
      return (volume / 10000).toFixed(1) + '万';
    }
    return volume.toFixed(0);
  }

  /**
   * 滚动到指定 K 线索引（用于形态命中联动）
   * - 将 endIndex 居中显示在可见窗口
   * - 若 endIndex 已可见则不调整（保持用户当前视图）
   * - 通过 offsetX 调整实现，不变更 zoomLevel
   * @param endIndex 目标 K 线索引（klineData 中的下标）
   */
  function scrollToIndex(endIndex: number): void {
    if (klineData.length === 0) return;
    if (endIndex < 0 || endIndex >= klineData.length) return;

    // 计算当前可见窗口（与绘制共用同一窗口计算）
    const { startIdx, visibleCount } = getVisibleWindow();
    const visibleEndIdx = startIdx + visibleCount;

    // 若已可见则不调整
    if (endIndex >= startIdx && endIndex < visibleEndIdx) {
      return;
    }

    // 居中显示：目标 startIdx = endIndex - floor(visibleCount / 2)
    const targetStart = endIndex - Math.floor(visibleCount / 2);
    const maxOffset = Math.max(0, klineData.length - visibleCount);
    const targetOffset = Math.max(0, klineData.length - visibleCount - targetStart);
    offsetX.value = Math.min(targetOffset, maxOffset);
    requestRedraw();
  }

  /**
   * 鼠标按下事件处理（开始拖动）
   */
  function onMouseDown(event: MouseEvent): void {
    isDragging = true;
    dragStartX = event.clientX;
    dragStartOffset = offsetX.value;
    // 开始拖动时隐藏tooltip，避免平移过程中tooltip停留或闪烁
    hoveredIndex = null;
    tooltipInfo.value = { ...tooltipInfo.value, visible: false };
    klineTooltipInfo.value = { ...klineTooltipInfo.value, visible: false };
    // 改变鼠标样式
    if (canvasRef.value) {
      canvasRef.value.style.cursor = 'grabbing';
    }
  }

  /**
   * 鼠标移动事件处理（拖动 + tooltip 检测）
   */
  function onMouseMove(event: MouseEvent): void {
    if (isDragging) {
      // 拖动模式：更新偏移量
      const deltaX = event.clientX - dragStartX;
      // 向左拖动（查看更早数据）→ offsetX 增大
      // 使用动态步长计算拖动灵敏度
      const { visibleCount, dynamicCandleStep } = getVisibleWindow();

      const deltaOffset = Math.round(deltaX / dynamicCandleStep);
      const newOffset = dragStartOffset + deltaOffset;

      // 计算最大偏移量
      const maxOffset = Math.max(0, klineData.length - visibleCount);

      offsetX.value = Math.min(Math.max(0, newOffset), maxOffset);
      requestRedraw();
    } else {
      // 非拖动模式：检测 tooltip
      checkTooltip(event);
    }
  }

  /**
   * 鼠标松开事件处理（结束拖动）
   */
  function onMouseUp(): void {
    if (isDragging) {
      isDragging = false;
      if (canvasRef.value) {
        canvasRef.value.style.cursor = 'grab';
      }
    }
  }

  /**
   * 检测鼠标是否悬停在交易标注或形态标注上
   * - 优先匹配形态标注（位于更外侧，先遍历避免被内部交易标注遮蔽）
   * - 命中形态时填充 patternCode / patternName / patternDirection / patternStrength
   */
  function checkTooltip(event: MouseEvent): void {
    const canvas = canvasRef.value;
    if (!canvas) return;

    const rect = canvas.getBoundingClientRect();
    const mouseX = event.clientX - rect.left;
    const mouseY = event.clientY - rect.top;
    const { chartWidth } = getVisibleWindow();
    const previousHover = hoveredIndex;

    // 统一锚定策略（与K线数据tooltip一致）：水平锚定悬停蜡烛/标注中心X并钳制防溢出，
    // 垂直取鼠标Y，方向按鼠标处于图表上下半区确定；保证两类tooltip与鼠标位置关系一致、切换不跳变
    const placementForMouse = (): 'top' | 'bottom' => (mouseY < rect.height / 2 ? 'bottom' : 'top');

    // 优先检查形态标注（位置更靠外）
    for (const area of patternMarkerAreas) {
      const dx = mouseX - area.x;
      const dy = mouseY - area.y;
      if (dx * dx + dy * dy <= area.radius * area.radius) {
        const hit = area.hit;
        tooltipInfo.value = {
          visible: true,
          x: clampAnchorX(area.x, chartWidth),
          y: mouseY,
          placement: placementForMouse(),
          tradeType: '',
          tradePrice: 0,
          tradeCount: 0,
          holdingCount: 0,
          patternCode: hit.code,
          patternName: hit.name,
          patternDirection: hit.direction,
          patternStrength: hit.strength,
        };
        // 命中标注时隐藏K线数据tooltip（两类tooltip互斥）
        hoveredIndex = null;
        klineTooltipInfo.value = { ...klineTooltipInfo.value, visible: false };
        if (previousHover !== null) requestRedraw();
        return;
      }
    }

    // 再检查交易标注
    for (const area of markerAreas) {
      const dx = mouseX - area.x;
      const dy = mouseY - area.y;
      if (dx * dx + dy * dy <= area.radius * area.radius) {
        tooltipInfo.value = {
          visible: true,
          x: clampAnchorX(area.x, chartWidth),
          y: mouseY,
          placement: placementForMouse(),
          tradeType: area.record.tradeType,
          tradePrice: area.record.tradePrice,
          tradeCount: area.record.tradeCount,
          holdingCount: area.record.holdingCount,
        };
        // 命中标注时隐藏K线数据tooltip（两类tooltip互斥）
        hoveredIndex = null;
        klineTooltipInfo.value = { ...klineTooltipInfo.value, visible: false };
        if (previousHover !== null) requestRedraw();
        return;
      }
    }

    // 最后检查K线蜡烛命中（悬停某一交易日显示K线数据tooltip）
    const klineHit = checkKlineHit(mouseX, mouseY, rect);
    if (klineHit) {
      klineTooltipInfo.value = klineHit;
      tooltipInfo.value = { ...tooltipInfo.value, visible: false };
      // 图例跟随悬停 K 线，仅在悬停索引变化时重绘
      if (previousHover !== hoveredIndex) requestRedraw();
      return;
    }

    // 都没有命中则隐藏（保证任一时刻只显示一个tooltip）
    hoveredIndex = null;
    tooltipInfo.value = { ...tooltipInfo.value, visible: false };
    klineTooltipInfo.value = { ...klineTooltipInfo.value, visible: false };
    // 图例值回落到可见窗口最后一根
    if (previousHover !== null) requestRedraw();
  }

  /**
   * 检测鼠标是否悬停在某根蜡烛（某一交易日）上
   * - 使用与绘制共用的 getVisibleWindow() 参数，保证缩放/平移后命中准确
   * - 价格字段（开/收/高/低）任一缺失时不命中，保证tooltip数据可信
   * - 涨跌额/涨跌幅直接读取K线数据已存储字段，不做前端计算
   * @param mouseX 鼠标相对Canvas的X坐标
   * @param mouseY 鼠标相对Canvas的Y坐标
   * @param rect Canvas边界矩形（用于弹出方向判断）
   * @returns 命中返回K线数据tooltip信息，未命中返回null
   */
  function checkKlineHit(mouseX: number, mouseY: number, rect: DOMRect): KlineTooltipInfo | null {
    if (klineData.length === 0) return null;

    const { chartWidth, startIdx, visibleCount, dynamicCandleStep } = getVisibleWindow();
    // 价格轴区域（右侧）不参与命中
    if (mouseX >= chartWidth || dynamicCandleStep <= 0) return null;

    // 索引除法命中：每根蜡烛及其间距归属该蜡烛，与视觉宽度一致
    const mouseIndex = Math.floor(mouseX / dynamicCandleStep);
    if (mouseIndex < 0 || mouseIndex >= visibleCount) return null;

    // 可见数据不足可见数量时，绘制从索引0开始（见 drawChart 的 slice(max(0, startIdx), ...)）
    const dataIndex = Math.max(0, startIdx) + mouseIndex;
    if (dataIndex < 0 || dataIndex >= klineData.length) return null;

    const kline = klineData[dataIndex];
    if (!kline) return null;
    if (kline.open == null || kline.close == null || kline.high == null || kline.low == null) {
      return null;
    }

    // 涨跌信息读取已存储字段（数据库已持久化）；null表示数据缺失，展示占位符
    const changeAmount = kline.changeAmount ?? null;
    const changePercent = kline.changePercent ?? null;
    const trend: KlineTooltipInfo['trend'] =
      changeAmount == null ? 'flat' : changeAmount > 0 ? 'up' : changeAmount < 0 ? 'down' : 'flat';

    // 悬停索引：图例与 tooltip 共用
    hoveredIndex = dataIndex;

    // 锚点X锚定蜡烛中心并钳制在有效范围内，防止tooltip被容器左右边缘裁剪
    const candleCenterX = mouseIndex * dynamicCandleStep + dynamicCandleStep / 2;
    const clampedX = clampAnchorX(candleCenterX, chartWidth);

    return {
      visible: true,
      x: clampedX,
      y: mouseY,
      // 与标注tooltip一致：鼠标位于图表上半区时向下弹出，避免被容器裁剪
      placement: mouseY < rect.height / 2 ? 'bottom' : 'top',
      date: kline.tradeDate,
      open: kline.open,
      close: kline.close,
      high: kline.high,
      low: kline.low,
      changeAmount,
      changePercent,
      trend,
      indicatorValues: buildTooltipIndicatorValues(dataIndex),
    };
  }

  /**
   * 组装 tooltip 中的主图叠加指标值：
   * MA 按配置顺序，BOLL 三条轨道；副图指标不进入 tooltip。
   */
  function buildTooltipIndicatorValues(index: number): IndicatorDisplayValue[] {
    const values: IndicatorDisplayValue[] = [];

    for (const series of indicatorSeries.ma) {
      if (!series.visible) continue;
      const value = series.values[index];
      values.push({
        label: `MA${series.period}`,
        color: series.color,
        value: value != null && Number.isFinite(value) ? value : null,
        precision: 'price',
      });
    }

    const boll = indicatorSeries.boll;
    if (boll && indicatorConfig.boll.visible) {
      const entries: Array<{ label: string; series: Array<number | null>; color: string }> = [
        { label: 'BOLL上轨', series: boll.upper, color: indicatorConfig.boll.colors.band },
        { label: 'BOLL中轨', series: boll.mid, color: indicatorConfig.boll.colors.mid },
        { label: 'BOLL下轨', series: boll.lower, color: indicatorConfig.boll.colors.band },
      ];
      for (const entry of entries) {
        const value = entry.series[index];
        values.push({
          label: entry.label,
          color: entry.color,
          value: value != null && Number.isFinite(value) ? value : null,
          precision: 'price',
        });
      }
    }

    return values;
  }

  /**
   * 鼠标滚轮事件处理（缩放功能）
   * 向上滚动放大（zoomLevel增加），向下滚动缩小（zoomLevel减少）
   * 以鼠标位置为中心进行缩放，保持该位置对应的K线索引不变
   */
  function onWheel(event: WheelEvent): void {
    // 阻止页面滚动
    event.preventDefault();

    const canvas = canvasRef.value;
    if (!canvas) return;

    const rect = canvas.getBoundingClientRect();
    const mouseX = event.clientX - rect.left;

    // 计算当前的动态步长和可见数量（与绘制共用同一窗口计算）
    const { chartWidth, startIdx, dynamicCandleStep: oldDynamicCandleStep } = getVisibleWindow();

    // 计算鼠标位置对应的K线索引（相对于可见区域的起始索引）
    const mouseKlineIndex = Math.floor(mouseX / oldDynamicCandleStep) + startIdx;

    // 应用缩放：向上滚动(deltaY < 0)放大，向下滚动(deltaY > 0)缩小
    const scaleFactor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
    const newZoomLevel = Math.min(5.0, Math.max(0.3, zoomLevel.value * scaleFactor));

    // 如果缩放级别没有变化，直接返回
    if (newZoomLevel === zoomLevel.value) return;

    // 更新缩放级别
    zoomLevel.value = newZoomLevel;

    // 计算新的可见数量和步长
    const baseVisibleCount = Math.floor(chartWidth / CHART_CONFIG.CANDLE_STEP);
    const newActualVisibleCount = Math.max(5, Math.floor(baseVisibleCount / newZoomLevel));
    const newDynamicCandleStep = chartWidth / newActualVisibleCount;

    // 调整offsetX以保持鼠标位置的K线索引不变
    const newStartIdx = mouseKlineIndex - Math.floor(mouseX / newDynamicCandleStep);
    const newOffset = klineData.length - newActualVisibleCount - newStartIdx;

    // 边界检查：确保offsetX在有效范围内
    const maxOffset = Math.max(0, klineData.length - newActualVisibleCount);
    offsetX.value = Math.min(Math.max(0, newOffset), maxOffset);

    // 触发重绘
    requestRedraw();
  }

  /**
   * 鼠标离开画布事件处理
   */
  function onMouseLeave(): void {
    isDragging = false;
    hoveredIndex = null;
    tooltipInfo.value = { ...tooltipInfo.value, visible: false };
    klineTooltipInfo.value = { ...klineTooltipInfo.value, visible: false };
    if (canvasRef.value) {
      canvasRef.value.style.cursor = 'grab';
    }
    // 图例回落到可见窗口最后一根
    requestRedraw();
  }

  /**
   * 释放 Canvas 资源
   */
  function destroy(): void {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    klineData = [];
    indicatorSeries = emptyBundle();
    indicatorConfig = JSON.parse(JSON.stringify(DEFAULT_INDICATORS_CONFIG)) as IndicatorsConfig;
    tradeRecords = [];
    markerAreas = [];
    // 清理形态标注状态（避免组件卸载后悬空引用）
    patternHits = [];
    patternMarkerAreas = [];
    zones = [];
    hoveredIndex = null;
    paneTops.value = [];
    // 重置缩放级别
    zoomLevel.value = 1.0;
    // 重置K线数据tooltip状态
    klineTooltipInfo.value = { ...klineTooltipInfo.value, visible: false, indicatorValues: [] };
  }

  // 组件卸载时自动清理
  onUnmounted(() => {
    destroy();
  });

  return {
    offsetX,
    zoomLevel,
    tooltipInfo,
    klineTooltipInfo,
    /** 图例取值索引（悬停 K 线，无悬停为可见窗口最后一根） */
    legendIndex,
    /** 各副图窗格顶部像素偏移 */
    paneTops,
    setData,
    setIndicators,
    setMaSeries,
    setPatternMarkers,
    clearPatternMarkers,
    setZones,
    scrollToIndex,
    drawChart,
    onMouseDown,
    onMouseMove,
    onMouseUp,
    onMouseLeave,
    onWheel,
    destroy,
  };
}
