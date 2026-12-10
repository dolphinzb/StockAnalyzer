import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MarketDataAPI,
  SecuritiesRefreshProgress,
  SecuritiesRefreshStep,
} from '../../shared/types';
import {
  acknowledgeRefreshSession,
  refreshSession,
  refreshVisible,
  resetRefreshSession,
  setSecuritiesRefreshApiGetter,
  startRefreshSession,
} from '../../src/stores/securitiesRefresh';

describe('股票列表更新进度 store', () => {
  let emit: (progress: SecuritiesRefreshProgress) => void;
  let unsubscribe: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetRefreshSession();
    unsubscribe = vi.fn();
    setSecuritiesRefreshApiGetter(
      () =>
        ({
          onRefreshProgress: (callback: (progress: SecuritiesRefreshProgress) => void) => {
            emit = callback;
            return unsubscribe;
          },
        }) as unknown as MarketDataAPI
    );
  });

  afterEach(() => {
    resetRefreshSession();
    setSecuritiesRefreshApiGetter(() => undefined);
  });

  it('按进度事件更新阶段、计数与最终结果', () => {
    startRefreshSession();
    expect(refreshVisible.value).toBe(true);
    expect(refreshSession.value).toMatchObject({ stage: 'universe', running: true });

    emit({ stage: 'industry', processed: 1, total: 4 });
    expect(refreshSession.value).toMatchObject({ stage: 'industry', processed: 1, total: 4 });

    emit({
      stage: 'done',
      success: true,
      total: 5000,
      active: 4900,
      industryUpdated: 12,
    });
    expect(refreshSession.value).toMatchObject({ stage: 'done', running: false });
    expect(refreshSession.value?.result).toMatchObject({
      success: true,
      total: 5000,
      active: 4900,
      industryUpdated: 12,
    });
    expect(refreshVisible.value).toBe(true);
  });

  it('用事件中的步骤快照整体替换，并保留失败原因', () => {
    startRefreshSession();
    expect(refreshSession.value?.steps).toHaveLength(11);

    const steps: SecuritiesRefreshStep[] = [
      { id: 'sse_active', label: '上交所名录', status: 'done', count: 2241, durationMs: 1200 },
      { id: 'szse_active', label: '深交所名录', status: 'running', startedAt: Date.now() },
      { id: 'sse_delist', label: '上交所退市清单', status: 'failed', error: '网络错误', durationMs: 300 },
    ];
    emit({ stage: 'universe', steps });

    expect(refreshSession.value?.steps).toHaveLength(3);
    expect(refreshSession.value?.steps[1]).toMatchObject({ status: 'running' });
    expect(refreshSession.value?.steps[2]).toMatchObject({
      status: 'failed',
      error: '网络错误',
    });
  });

  it('确认关闭后不再显示，下一次更新重新显示', () => {
    startRefreshSession();
    emit({ stage: 'done', success: false, error: '更新失败' });
    acknowledgeRefreshSession();
    expect(refreshVisible.value).toBe(false);

    startRefreshSession();
    expect(refreshVisible.value).toBe(true);
    expect(refreshSession.value?.result).toBeNull();
  });

  it('重置时取消事件订阅', () => {
    startRefreshSession();
    resetRefreshSession();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
