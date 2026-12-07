/**
 * 证券行业数据的同步状态与控制命令
 *
 * 行为：
 * - 挂载期间轮询状态：运行中 2 秒，空闲 10 秒
 * - 控制命令失败时抛给页面展示，不静默吞掉
 * - 同步是后台任务，`sync()` 返回后立即结束，进度靠轮询
 */

import { computed, ref, type ComputedRef, type Ref } from 'vue';
import type { IndustryAPI, IndustrySyncMode, IndustrySyncStatus } from '../../shared/types';
import { useToast } from './useToast';

declare global {
  interface Window {
    industryAPI?: IndustryAPI;
  }
}

/** 运行中轮询间隔（毫秒） */
const POLL_INTERVAL_RUNNING_MS = 2000;
/** 空闲轮询间隔（毫秒） */
const POLL_INTERVAL_IDLE_MS = 10000;

export interface UseMarketIndustrySync {
  status: Ref<IndustrySyncStatus | null>;
  error: Ref<string | null>;
  /** 当前发起的模式（按钮禁用用） */
  pendingMode: Ref<IndustrySyncMode | null>;
  /** 同步进行中或命令在途 */
  busy: ComputedRef<boolean>;
  refresh: () => Promise<void>;
  sync: (mode: IndustrySyncMode, forceRetryFailed?: boolean) => Promise<void>;
  cancel: () => Promise<void>;
  startPolling: () => void;
  stopPolling: () => void;
}

export function useMarketIndustrySync(): UseMarketIndustrySync {
  const status = ref<IndustrySyncStatus | null>(null);
  const error = ref<string | null>(null);
  const pendingMode = ref<IndustrySyncMode | null>(null);
  const { showToast } = useToast();

  let timer: ReturnType<typeof setTimeout> | null = null;
  let polling = false;

  const api = (): IndustryAPI | undefined => window.industryAPI;

  const busy = computed(() => pendingMode.value !== null || status.value?.running === true);

  /** 按当前运行态安排下一次轮询 */
  function reschedule(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!polling) {
      return;
    }
    const interval = status.value?.running ? POLL_INTERVAL_RUNNING_MS : POLL_INTERVAL_IDLE_MS;
    timer = setTimeout(() => {
      timer = null;
      void refresh();
    }, interval);
  }

  async function refresh(): Promise<void> {
    const target = api();
    if (!target) {
      error.value = '行业同步接口不可用，请重启应用';
      reschedule();
      return;
    }
    try {
      status.value = await target.getStatus();
      error.value = null;
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      reschedule();
    }
  }

  async function sync(mode: IndustrySyncMode, forceRetryFailed = false): Promise<void> {
    const target = api();
    if (!target) {
      error.value = '行业同步接口不可用，请重启应用';
      showToast(error.value, 'error');
      return;
    }
    pendingMode.value = mode;
    try {
      const result = await target.sync({ mode, forceRetryFailed });
      if (!result.success) {
        const message = result.error ?? '启动行业同步失败';
        error.value = message;
        showToast(message, 'error');
      } else {
        error.value = null;
        showToast(mode === 'all' ? '已开始全量刷新行业数据' : '已开始补齐缺失行业', 'success');
      }
      await refresh();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      error.value = message;
      showToast(message, 'error');
    } finally {
      pendingMode.value = null;
    }
  }

  async function cancel(): Promise<void> {
    const target = api();
    if (!target) {
      return;
    }
    try {
      await target.cancel();
      await refresh();
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause);
    }
  }

  function startPolling(): void {
    polling = true;
    void refresh();
  }

  function stopPolling(): void {
    polling = false;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return {
    status,
    error,
    pendingMode,
    busy,
    refresh,
    sync,
    cancel,
    startPolling,
    stopPolling,
  };
}
