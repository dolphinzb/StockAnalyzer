import { computed, onUnmounted, ref, watch, type Ref } from 'vue';
import { computeMaSeries } from '../../shared/indicators/ma';
import { DEFAULT_MA_CONFIG, type MaConfig, type MaLineConfig, type MaSeries } from '../../shared/types';
import { useConfig } from './useConfig';

const PALETTE = ['#facc15', '#f472b6', '#38bdf8', '#a78bfa', '#34d399', '#fb923c', '#60a5fa', '#e879f9'];
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

const sharedLines = ref<MaLineConfig[]>(DEFAULT_MA_CONFIG.lines.map(line => ({ ...line })));
let configLoaded = false;
let loadPromise: Promise<void> | null = null;

function cloneLines(lines: MaLineConfig[]): MaLineConfig[] {
  return lines.map(line => ({ ...line }));
}

function normalizeLines(raw: unknown): MaLineConfig[] {
  if (!Array.isArray(raw)) return cloneLines(DEFAULT_MA_CONFIG.lines);
  const seen = new Set<number>();
  const lines: MaLineConfig[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const candidate = item as Partial<MaLineConfig>;
    if (typeof candidate.period !== 'number' || !Number.isInteger(candidate.period)) continue;
    if (candidate.period < 2 || candidate.period > 250) continue;
    if (typeof candidate.color !== 'string' || !HEX_COLOR.test(candidate.color)) continue;
    if (typeof candidate.visible !== 'boolean') continue;
    if (seen.has(candidate.period)) continue;
    seen.add(candidate.period);
    lines.push({ period: candidate.period, color: candidate.color, visible: candidate.visible });
    if (lines.length === 8) break;
  }
  return lines.length > 0 ? lines : cloneLines(DEFAULT_MA_CONFIG.lines);
}

function ensureConfigLoaded(): Promise<void> {
  if (configLoaded) return Promise.resolve();
  if (loadPromise) return loadPromise;
  loadPromise = window.configAPI.getConfig()
    .then(config => {
      sharedLines.value = normalizeLines(config?.ma?.lines);
      configLoaded = true;
    })
    .catch(() => {
      sharedLines.value = cloneLines(DEFAULT_MA_CONFIG.lines);
      configLoaded = true;
    });
  return loadPromise;
}

export function useMaIndicator() {
  const { saveConfig, error: configError } = useConfig();
  const klines = ref<Array<{ close: number | null }>>([]);
  const settingsVisible = ref(false);
  const error = ref<string | null>(null);
  const saving = ref(false);

  const lines = computed<MaLineConfig[]>(() => sharedLines.value);
  const series = computed<MaSeries[]>(() => computeMaSeries(klines.value.map(k => k.close), sharedLines.value));

  void ensureConfigLoaded();

  function recompute(nextKlines: Array<{ close: number | null }>): void {
    klines.value = nextKlines;
  }

  async function toggleLine(period: number): Promise<void> {
    const next = sharedLines.value.map(line =>
      line.period === period ? { ...line, visible: !line.visible } : { ...line }
    );
    await saveLines(next);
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

  async function saveLines(next: MaLineConfig[]): Promise<boolean> {
    if (saving.value) {
      error.value = '均线配置正在保存中';
      return false;
    }
    if (next.length === 0 || next.length > 8) {
      error.value = '均线数量需在 1~8 条之间';
      return false;
    }
    const periods = new Set(next.map(line => line.period));
    if (periods.size !== next.length) {
      error.value = '均线天数不可重复';
      return false;
    }
    const previous = cloneLines(sharedLines.value);
    sharedLines.value = cloneLines(next);
    error.value = null;
    saving.value = true;
    try {
      const currentConfig = await window.configAPI.getConfig();
      const nextConfig: MaConfig = { lines: cloneLines(next) };
      const ok = await saveConfig({ ...currentConfig, ma: nextConfig });
      if (!ok) {
        sharedLines.value = previous;
        error.value = configError.value ?? '保存均线配置失败';
      }
      return ok;
    } catch (caught) {
      sharedLines.value = previous;
      error.value = caught instanceof Error ? caught.message : '保存均线配置失败';
      return false;
    } finally {
      saving.value = false;
    }
  }

  function openSettings(): void {
    error.value = null;
    settingsVisible.value = true;
  }

  function closeSettings(): void {
    settingsVisible.value = false;
  }

  watch(sharedLines, () => {
    if (klines.value.length > 0) {
      klines.value = [...klines.value];
    }
  });

  onUnmounted(() => {
    klines.value = [];
  });

  return {
    lines,
    series,
    settingsVisible,
    error,
    saving,
    recompute,
    toggleLine,
    buildNextLine,
    saveLines,
    openSettings,
    closeSettings,
  };
}

export function __resetMaIndicatorStateForTests(): void {
  sharedLines.value = cloneLines(DEFAULT_MA_CONFIG.lines);
  configLoaded = false;
  loadPromise = null;
}

export function __setMaLinesForTests(lines: MaLineConfig[]): Ref<MaLineConfig[]> {
  sharedLines.value = cloneLines(lines);
  return sharedLines;
}
