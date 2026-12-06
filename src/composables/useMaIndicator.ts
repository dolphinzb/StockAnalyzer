import { computed, onUnmounted, ref, type Ref } from 'vue';
import { computeMaSeries } from '../../shared/indicators/ma';
import {
  DEFAULT_INDICATORS_CONFIG,
  type IndicatorsConfig,
  type MaLineConfig,
  type MaSeries,
} from '../../shared/types';
import {
  __resetIndicatorConfigForTests,
  __setIndicatorsForTests,
  useIndicatorConfig,
} from './useIndicatorConfig';

const PALETTE = ['#facc15', '#f472b6', '#38bdf8', '#a78bfa', '#34d399', '#fb923c', '#60a5fa', '#e879f9'];

function cloneLines(lines: MaLineConfig[]): MaLineConfig[] {
  return lines.map(line => ({ ...line }));
}

function buildNextLine(current: MaLineConfig[]): MaLineConfig | null {
  if (current.length >= 8) return null;
  const used = new Set(current.map(line => line.period));
  let period = 2;
  while (used.has(period) && period <= 250) period += 1;
  if (period > 250) return null;
  const usedColors = new Set(current.map(line => line.color));
  const color = PALETTE.find(candidate => !usedColors.has(candidate)) ?? PALETTE[current.length % PALETTE.length];
  return { period, color, visible: true };
}

/**
 * MA 均线视图（兼容层）
 *
 * 指标配置已统一收敛到 `useIndicatorConfig`，本 composable 只暴露 MA 子集，
 * 供形态扫描页等未迁移到共享图表组件的宿主继续使用。
 */
export function useMaIndicator() {
  const indicator = useIndicatorConfig();
  const klines = ref<Array<{ close: number | null }>>([]);

  const lines = computed<MaLineConfig[]>(() => indicator.config.value.ma.lines);
  const series = computed<MaSeries[]>(() => computeMaSeries(klines.value.map(k => k.close), lines.value));

  function recompute(nextKlines: Array<{ close: number | null }>): void {
    klines.value = nextKlines;
  }

  async function toggleLine(period: number): Promise<void> {
    void indicator.toggleMaLine(period);
  }

  async function saveLines(next: MaLineConfig[]): Promise<boolean> {
    if (next.length === 0 || next.length > 8) {
      indicator.error.value = '均线数量需在 1~8 条之间';
      return false;
    }
    const periods = new Set(next.map(line => line.period));
    if (periods.size !== next.length) {
      indicator.error.value = '均线天数不可重复';
      return false;
    }
    const config: IndicatorsConfig = {
      ...JSON.parse(JSON.stringify(indicator.config.value)) as IndicatorsConfig,
      ma: { lines: cloneLines(next) },
    };
    return indicator.saveIndicators(config);
  }

  onUnmounted(() => {
    klines.value = [];
  });

  return {
    lines,
    series,
    settingsVisible: indicator.settingsVisible,
    error: indicator.error,
    saving: indicator.saving,
    recompute,
    toggleLine,
    buildNextLine,
    saveLines,
    openSettings: indicator.openSettings,
    closeSettings: indicator.closeSettings,
    /** 完整指标配置，供共享设置弹窗使用 */
    config: indicator.config,
    saveIndicators: indicator.saveIndicators,
  };
}

export function __resetMaIndicatorStateForTests(): void {
  __resetIndicatorConfigForTests();
}

export function __setMaLinesForTests(lines: MaLineConfig[]): Ref<MaLineConfig[]> {
  const config: IndicatorsConfig = {
    ...JSON.parse(JSON.stringify(DEFAULT_INDICATORS_CONFIG)) as IndicatorsConfig,
    ma: { lines: cloneLines(lines) },
  };
  __setIndicatorsForTests(config);
  return ref(cloneLines(lines));
}
