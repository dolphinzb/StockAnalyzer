import type {
  IndustryMatchLevel,
  PatternSimilarityProgress,
  PatternSimilarityRequest,
  PatternSimilarityResult,
  SimilarityHit,
  SimilarityScope,
} from '@shared/types';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

/** 页面参数（与 request 可选字段一一对应，个别字段在 store 内固定） */
export interface PatternSimilarityParams {
  windowLength: number;
  scope: SimilarityScope;
  minShapeSimilarity: number;
  topK: number;
  horizons: number[];
  includeInactive: boolean;
  industryMatchLevel: IndustryMatchLevel;
  rangeStart: string | null;
}

/** 可选周期（UI 多选） */
export const SIMILARITY_HORIZON_OPTIONS = [1, 3, 5, 10, 20] as const;
/** 窗口预设 */
export const SIMILARITY_WINDOW_OPTIONS = [10, 20, 40] as const;

const DEFAULT_PARAMS: PatternSimilarityParams = {
  windowLength: 20,
  scope: 'market',
  minShapeSimilarity: 0.9,
  // 0 = 不截断，全部命中；显式 >0 才截断
  topK: 0,
  horizons: [1, 3, 5, 10, 20],
  includeInactive: true,
  industryMatchLevel: 'primary',
  rangeStart: null,
};

/**
 * 形态相似性检索 store
 *
 * - 参数、结果、进度、取消状态与当前选中命中统一收口，页面只做展示
 * - 进度事件按 requestId 过滤，避免旧请求的迟到事件污染当前进度
 */
export const usePatternSimilarityStore = defineStore('patternSimilarity', () => {
  const params = ref<PatternSimilarityParams>({ ...DEFAULT_PARAMS });
  const result = ref<PatternSimilarityResult | null>(null);
  const running = ref(false);
/** 取消已发出、等待主进程返回部分结果（按钮显示"正在停止…"） */
const stopping = ref(false);
  const progress = ref<PatternSimilarityProgress | null>(null);
  const error = ref<string | null>(null);
  const selectedHit = ref<SimilarityHit | null>(null);
  const requestId = ref<string | null>(null);
  /** 已加载的命中明细（首页 + 每次「加载更多」追加） */
  const hits = ref<SimilarityHit[]>([]);
  /** 截断前的命中总数 */
  const totalHits = ref(0);
  const loadingMore = ref(false);

  let unsubscribeProgress: (() => void) | null = null;

  /** 结果是否可用（有命中或至少完成过一次检索） */
  const hasResult = computed(() => result.value !== null);
  /** 命中样本数（去重后，全量） */
  const hitCount = computed(() => totalHits.value);
  /** 是否还有未加载的命中明细 */
  const hasMoreHits = computed(() => hits.value.length < totalHits.value);
  /** 总体样本不足（隐藏结论类文案） */
  const insufficientSample = computed(() => {
    if (!result.value) return false;
    return result.value.aggregate.every(stat => stat.insufficientSample);
  });

  function ensureProgressSubscription(): void {
    const api = window.analysisAPI;
    if (!api || unsubscribeProgress) {
      return;
    }
    unsubscribeProgress = api.onProgress(event => {
      if (event.requestId !== requestId.value) {
        return;
      }
      progress.value = event;
    });
  }

  /** 合并参数（不触发检索） */
  function setParams(patch: Partial<PatternSimilarityParams>): void {
    params.value = { ...params.value, ...patch };
  }

  /** 勾选/取消一个周期；至少保留一个 */
  function toggleHorizon(horizon: number): void {
    const current = new Set(params.value.horizons);
    if (current.has(horizon)) {
      if (current.size === 1) {
        return;
      }
      current.delete(horizon);
    } else {
      current.add(horizon);
    }
    params.value = {
      ...params.value,
      horizons: [...current].sort((a, b) => a - b),
    };
  }

  /** 恢复默认参数（不影响已有结果） */
  function resetParams(): void {
    params.value = { ...DEFAULT_PARAMS };
  }

  /**
   * 发起检索
   *
   * 全市场检索为耗时操作，运行中不允许重复触发；失败保留上一次结果便于对照。
   */
  async function run(stockCode: string): Promise<void> {
    if (running.value) {
      return;
    }
    const api = window.analysisAPI;
    if (!api) {
      error.value = '分析 API 不可用（preload 未加载）';
      return;
    }

    const id = `ps-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    requestId.value = id;
    running.value = true;
    error.value = null;
    progress.value = { requestId: id, phase: 'scan', processed: 0, total: 0, percent: 0 };
    selectedHit.value = null;
    hits.value = [];
    totalHits.value = 0;
    ensureProgressSubscription();

    const request: PatternSimilarityRequest = {
      requestId: id,
      stockCode,
      windowLength: params.value.windowLength,
      scope: params.value.scope,
      minShapeSimilarity: params.value.minShapeSimilarity,
      topK: params.value.topK,
      horizons: [...params.value.horizons],
      includeInactive: params.value.includeInactive,
      industryMatchLevel: params.value.industryMatchLevel,
      rangeStart: params.value.rangeStart ?? undefined,
    };

    try {
      const next = await api.runPatternSimilarity(request);
      result.value = next;
      hits.value = [...next.hits];
      totalHits.value = next.totalHits;
      selectedHit.value = next.hits[0] ?? null;
    } catch (caught) {
      error.value = caught instanceof Error ? caught.message : String(caught);
    } finally {
      running.value = false;
      stopping.value = false;
      requestId.value = null;
    }
  }

  /**
   * 加载下一页命中明细（每页 `hitPageSize` 条，路径随页返回）
   *
   * 只追加，不重排；若期间发起了新检索则丢弃本页。
   */
  async function loadMore(): Promise<void> {
    const api = window.analysisAPI;
    const current = result.value;
    if (!api || !current || loadingMore.value || hits.value.length >= totalHits.value) {
      return;
    }
    const runId = current.request.requestId;
    loadingMore.value = true;
    try {
      const page = await api.getHits({
        requestId: runId,
        offset: hits.value.length,
        limit: current.hitPageSize,
      });
      if (result.value?.request.requestId !== runId) {
        return;
      }
      if (page.offset === hits.value.length) {
        hits.value.push(...page.items);
      }
      totalHits.value = page.total;
    } catch (caught) {
      error.value = caught instanceof Error ? caught.message : String(caught);
    } finally {
      loadingMore.value = false;
    }
  }

  /** 取消当前检索（worker 收到标志位后 200 ms 级停止并返回已完成部分） */
  async function cancel(): Promise<void> {
    const api = window.analysisAPI;
    const id = requestId.value;
    if (!api || !id || stopping.value) {
      return;
    }
    stopping.value = true;
    try {
      await api.cancel(id);
    } catch (caught) {
      error.value = caught instanceof Error ? caught.message : String(caught);
      stopping.value = false;
    }
  }

  /** 选中命中（null 表示清除） */
  function selectHit(hit: SimilarityHit | null): void {
    selectedHit.value = hit;
  }

  /** 释放进度订阅（页面卸载时调用） */
  function dispose(): void {
    unsubscribeProgress?.();
    unsubscribeProgress = null;
  }

  return {
    params,
    result,
    running,
    stopping,
    progress,
    error,
    selectedHit,
    requestId,
    hits,
    totalHits,
    loadingMore,
    hasResult,
    hitCount,
    hasMoreHits,
    insufficientSample,
    setParams,
    toggleHorizon,
    resetParams,
    run,
    loadMore,
    cancel,
    selectHit,
    dispose,
  };
});
