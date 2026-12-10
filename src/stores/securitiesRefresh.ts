/**
 * 股票列表更新的横切进度状态
 *
 * App.vue 切换页面会卸载页面组件，因此进度会话保存在模块级 ref 中；
 * 只在内存中维护，不写磁盘、不轮询同步状态。
 */

import { computed, ref } from 'vue';
import type {
  MarketDataAPI,
  SecuritiesRefreshProgress,
  SecuritiesRefreshResult,
  SecuritiesRefreshStep,
} from '../../shared/types';
import { SECURITIES_REFRESH_STEPS } from '../../shared/types';

interface SecuritiesRefreshSession {
  stage: SecuritiesRefreshProgress['stage'];
  processed: number;
  total: number;
  startedAt: number;
  steps: SecuritiesRefreshStep[];
  result: SecuritiesRefreshResult | null;
  running: boolean;
  acknowledged: boolean;
}

const session = ref<SecuritiesRefreshSession | null>(null);
let unsubscribe: (() => void) | null = null;
let getApi: () => MarketDataAPI | undefined = () =>
  (globalThis as { window?: { marketDataAPI?: MarketDataAPI } }).window?.marketDataAPI;

/** 测试注入用：替换 API 来源 */
export function setSecuritiesRefreshApiGetter(getter: () => MarketDataAPI | undefined): void {
  getApi = getter;
}

function applyProgress(progress: SecuritiesRefreshProgress): void {
  const current = session.value;
  if (!current) {
    return;
  }
  if (progress.steps) {
    current.steps = progress.steps.map(step => ({ ...step }));
  }
  if (progress.stage === 'done') {
    current.running = false;
    current.stage = 'done';
    current.result = {
      success: progress.success ?? false,
      total: progress.total,
      active: progress.active,
      industryUpdated: progress.industryUpdated,
      error: progress.error,
    };
    return;
  }
  current.stage = progress.stage;
  if (progress.stage === 'industry') {
    current.processed = progress.processed ?? current.processed;
    current.total = progress.total ?? current.total;
  }
}

function ensureSubscription(): void {
  if (unsubscribe) {
    return;
  }
  unsubscribe = getApi()?.onRefreshProgress(applyProgress) ?? null;
}

/** 开始一次更新会话；已有运行中会话时不重复创建 */
export function startRefreshSession(): void {
  if (session.value?.running) {
    return;
  }
  ensureSubscription();
  session.value = {
    stage: 'universe',
    processed: 0,
    total: 0,
    startedAt: Date.now(),
    steps: SECURITIES_REFRESH_STEPS.map(({ id, label }) => ({
      id,
      label,
      status: 'pending',
    })),
    result: null,
    running: true,
    acknowledged: false,
  };
}

/** IPC Promise 结果作为最终状态兜底，防止进度事件丢失 */
export function finishRefreshSession(result: SecuritiesRefreshResult): void {
  if (!session.value) {
    return;
  }
  session.value.running = false;
  session.value.stage = 'done';
  session.value.result = result;
}

/** 用户在结果态点击关闭 */
export function acknowledgeRefreshSession(): void {
  if (session.value) {
    session.value.acknowledged = true;
  }
}

/** 清理会话与订阅（应用退出或测试） */
export function resetRefreshSession(): void {
  session.value = null;
  unsubscribe?.();
  unsubscribe = null;
}

export const refreshSession = computed(() => session.value);
export const refreshVisible = computed(() => session.value !== null && !session.value.acknowledged);
