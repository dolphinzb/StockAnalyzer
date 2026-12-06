import { computed, ref } from 'vue';
import {
  DEFAULT_INDICATORS_CONFIG,
  type IndicatorsConfig,
  type MaLineConfig,
  type SubIndicatorType,
} from '../../shared/types';
import { useConfig } from './useConfig';

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const SUB_TYPES: SubIndicatorType[] = ['macd', 'kdj', 'rsi'];

/** 深拷贝，避免调用方直接改写共享状态 */
function clone(config: IndicatorsConfig): IndicatorsConfig {
  return JSON.parse(JSON.stringify(config)) as IndicatorsConfig;
}

function isIntegerInRange(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * 指标配置校验（与主进程 `ipcValidation` 同规则）。
 * @returns 错误文案；合法时返回 null
 */
export function validateIndicatorsConfig(config: IndicatorsConfig): string | null {
  const lines = config?.ma?.lines;
  if (!Array.isArray(lines) || lines.length === 0) return '至少需要 1 条均线';
  if (lines.length > 8) return '均线最多 8 条';

  const periods = new Set<number>();
  for (const line of lines) {
    if (!isIntegerInRange(line.period, 2, 250)) return '均线天数需为 2~250 之间的整数';
    if (periods.has(line.period)) return '均线天数不可重复';
    if (typeof line.color !== 'string' || !HEX_COLOR.test(line.color)) return '均线颜色格式不合法';
    periods.add(line.period);
  }

  const { boll, macd, kdj, rsi, subPanes } = config;
  if (!isIntegerInRange(boll?.period, 2, 250)) return 'BOLL 周期需为 2~250 之间的整数';
  if (!(typeof boll.multiplier === 'number' && boll.multiplier >= 0.1 && boll.multiplier <= 5)) {
    return 'BOLL 标准差倍数需在 0.1~5 之间';
  }

  if (!isIntegerInRange(macd?.fast, 2, 200) || !isIntegerInRange(macd.slow, 3, 300) || !isIntegerInRange(macd.signal, 2, 100)) {
    return 'MACD 参数超出范围';
  }
  if (macd.fast >= macd.slow) return 'MACD 快线周期必须小于慢线周期';

  if (!isIntegerInRange(kdj?.period, 2, 200) || !isIntegerInRange(kdj.kPeriod, 2, 100) || !isIntegerInRange(kdj.dPeriod, 2, 100)) {
    return 'KDJ 参数超出范围';
  }

  if (!Array.isArray(rsi?.periods) || rsi.periods.length < 1 || rsi.periods.length > 3) return 'RSI 周期需为 1~3 个';
  if (rsi.periods.some((period) => !isIntegerInRange(period, 2, 250))) return 'RSI 周期需为 2~250 之间的整数';
  if (new Set(rsi.periods).size !== rsi.periods.length) return 'RSI 周期不可重复';
  if (!Array.isArray(rsi.colors) || rsi.colors.length !== rsi.periods.length) return 'RSI 颜色数量必须与周期数量一致';

  if (!Array.isArray(subPanes) || subPanes.length > 2) return '副图最多 2 个';
  if (new Set(subPanes).size !== subPanes.length) return '副图不可重复';
  if (subPanes.some((pane) => !SUB_TYPES.includes(pane))) return '副图指标类型不合法';

  return null;
}

/** 把主进程返回的配置与默认值合并，缺失段回落到默认值 */
function normalizeConfig(raw: unknown): IndicatorsConfig {
  const defaults = clone(DEFAULT_INDICATORS_CONFIG);
  if (typeof raw !== 'object' || raw === null) return defaults;

  const source = raw as Partial<IndicatorsConfig>;
  const merged: IndicatorsConfig = {
    ma: {
      lines: Array.isArray(source.ma?.lines) && source.ma.lines.length > 0
        ? source.ma.lines.map((line) => ({ ...line }))
        : defaults.ma.lines,
    },
    boll: {
      ...defaults.boll,
      ...(source.boll ?? {}),
      colors: { ...defaults.boll.colors, ...(source.boll?.colors ?? {}) },
    },
    macd: {
      ...defaults.macd,
      ...(source.macd ?? {}),
      colors: { ...defaults.macd.colors, ...(source.macd?.colors ?? {}) },
    },
    kdj: {
      ...defaults.kdj,
      ...(source.kdj ?? {}),
      colors: { ...defaults.kdj.colors, ...(source.kdj?.colors ?? {}) },
    },
    rsi: {
      periods: Array.isArray(source.rsi?.periods) && source.rsi.periods.length > 0 ? [...source.rsi.periods] : defaults.rsi.periods,
      colors: Array.isArray(source.rsi?.colors) && source.rsi.colors.length > 0 ? [...source.rsi.colors] : defaults.rsi.colors,
    },
    subPanes: Array.isArray(source.subPanes) ? [...source.subPanes] : defaults.subPanes,
    version: 1,
  };

  return validateIndicatorsConfig(merged) === null ? merged : defaults;
}

const sharedConfig = ref<IndicatorsConfig>(clone(DEFAULT_INDICATORS_CONFIG));
const sharedSettingsVisible = ref(false);
let configLoaded = false;
let loadPromise: Promise<void> | null = null;

function ensureConfigLoaded(): Promise<void> {
  if (configLoaded) return Promise.resolve();
  if (loadPromise) return loadPromise;
  loadPromise = window.configAPI
    .getConfig()
    .then((config) => {
      sharedConfig.value = normalizeConfig(config?.indicators);
      configLoaded = true;
    })
    .catch(() => {
      sharedConfig.value = clone(DEFAULT_INDICATORS_CONFIG);
      configLoaded = true;
    });
  return loadPromise;
}

export function useIndicatorConfig() {
  const { saveConfig, error: configError } = useConfig();
  const error = ref<string | null>(null);
  const saving = ref(false);

  const config = computed<IndicatorsConfig>(() => sharedConfig.value);
  const settingsVisible = sharedSettingsVisible;

  void ensureConfigLoaded();

  async function saveIndicators(next: IndicatorsConfig): Promise<boolean> {
    if (saving.value) {
      error.value = '指标配置正在保存中';
      return false;
    }
    const invalid = validateIndicatorsConfig(next);
    if (invalid) {
      error.value = invalid;
      return false;
    }

    const previous = clone(sharedConfig.value);
    sharedConfig.value = clone(next);
    error.value = null;
    saving.value = true;
    try {
      const currentConfig = await window.configAPI.getConfig();
      const ok = await saveConfig({ ...currentConfig, indicators: clone(next) });
      if (!ok) {
        sharedConfig.value = previous;
        error.value = configError.value ?? '保存指标配置失败';
      }
      return ok;
    } catch (caught) {
      sharedConfig.value = previous;
      error.value = caught instanceof Error ? caught.message : '保存指标配置失败';
      return false;
    } finally {
      saving.value = false;
    }
  }

  async function resetToDefault(): Promise<boolean> {
    return saveIndicators(clone(DEFAULT_INDICATORS_CONFIG));
  }

  async function toggleMaLine(period: number): Promise<boolean> {
    const next = clone(sharedConfig.value);
    next.ma.lines = next.ma.lines.map((line: MaLineConfig) => ({
      ...line,
      visible: line.period === period ? !line.visible : line.visible,
    }));
    return saveIndicators(next);
  }

  async function removeSubPane(type: SubIndicatorType): Promise<boolean> {
    const next = clone(sharedConfig.value);
    next.subPanes = next.subPanes.filter((pane) => pane !== type);
    return saveIndicators(next);
  }

  async function addSubPane(type: SubIndicatorType): Promise<{ ok: boolean; error?: string }> {
    if (sharedConfig.value.subPanes.includes(type)) return { ok: true };
    if (sharedConfig.value.subPanes.length >= 2) {
      error.value = '副图最多 2 个';
      return { ok: false, error: error.value };
    }
    const next = clone(sharedConfig.value);
    next.subPanes = [...next.subPanes, type];
    const ok = await saveIndicators(next);
    return ok ? { ok } : { ok, error: error.value ?? '保存指标配置失败' };
  }

  function openSettings(): void {
    error.value = null;
    settingsVisible.value = true;
  }

  function closeSettings(): void {
    settingsVisible.value = false;
  }

  return {
    config,
    settingsVisible,
    error,
    saving,
    saveIndicators,
    resetToDefault,
    toggleMaLine,
    addSubPane,
    removeSubPane,
    openSettings,
    closeSettings,
  };
}

export function __resetIndicatorConfigForTests(): void {
  sharedConfig.value = clone(DEFAULT_INDICATORS_CONFIG);
  sharedSettingsVisible.value = false;
  configLoaded = false;
  loadPromise = null;
}

export function __setIndicatorsForTests(config: IndicatorsConfig): void {
  sharedConfig.value = clone(config);
}
