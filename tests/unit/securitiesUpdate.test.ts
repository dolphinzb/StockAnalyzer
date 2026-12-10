import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketDataAPI } from '../../shared/types';
import { useSecuritiesUpdate } from '../../src/composables/useSecuritiesUpdate';
import {
  refreshSession,
  resetRefreshSession,
  setSecuritiesRefreshApiGetter,
} from '../../src/stores/securitiesRefresh';

beforeEach(() => {
  resetRefreshSession();
  setSecuritiesRefreshApiGetter(() => undefined);
});

afterEach(() => {
  resetRefreshSession();
});

function setup(api: Partial<MarketDataAPI>) {
  const refreshSecurities = vi.fn(
    api.refreshSecurities ?? (() => Promise.resolve({ success: true }))
  );
  const reload = vi.fn(() => Promise.resolve());
  const showToast = vi.fn();
  const updateApi = { refreshSecurities } as unknown as MarketDataAPI;
  const { updating, update } = useSecuritiesUpdate({
    getApi: () => updateApi,
    showToast,
    reload,
  });
  return { refreshSecurities, reload, showToast, updating, update };
}

describe('更新股票列表交互', () => {
  it('只调用一次直连通道，成功后刷新一次并提示结果', async () => {
    const { refreshSecurities, reload, showToast, updating, update } = setup({
      refreshSecurities: () =>
        Promise.resolve({ success: true, total: 100, active: 90, industryUpdated: 5 }),
    });

    const pending = update();
    expect(updating.value).toBe(true);
    await pending;

    expect(refreshSecurities).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining('名录 100 只，行业 5 只'),
      'success'
    );
    expect(updating.value).toBe(false);
  });

  it('更新期间重复点击不再发起请求', async () => {
    let resolveRefresh: ((value: { success: boolean }) => void) | null = null;
    const { refreshSecurities, reload, update } = setup({
      refreshSecurities: () =>
        new Promise(resolve => {
          resolveRefresh = resolve;
        }),
    });

    const first = update();
    const second = update();
    expect(refreshSecurities).toHaveBeenCalledOnce();

    resolveRefresh?.({ success: true });
    await Promise.all([first, second]);
    expect(reload).toHaveBeenCalledOnce();
  });

  it('失败时提示错误且不刷新列表', async () => {
    const { reload, showToast, update } = setup({
      refreshSecurities: () => Promise.resolve({ success: false, error: '同步正在进行中' }),
    });

    await update();

    expect(reload).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith('同步正在进行中', 'error');
  });

  it('未收到完成事件时以 Promise 结果写入终态', async () => {
    const { update } = setup({
      refreshSecurities: () =>
        Promise.resolve({ success: true, total: 100, active: 90, industryUpdated: 5 }),
    });

    await update();

    expect(refreshSession.value).toMatchObject({ running: false, stage: 'done' });
    expect(refreshSession.value?.result).toMatchObject({ success: true, total: 100 });
  });
});
