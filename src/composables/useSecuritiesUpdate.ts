/**
 * 股票列表页「更新股票列表」交互逻辑
 *
 * 只做一次 IPC 调用：主进程直接抓取名录与缺失行业并写回 securities。
 * 不轮询任何同步状态，不调用行业同步通道。
 */

import { ref } from 'vue';
import type { MarketDataAPI, SecuritiesRefreshResult } from '../../shared/types';
import {
  finishRefreshSession,
  startRefreshSession,
} from '../stores/securitiesRefresh';
import type { ToastType } from './useToast';

export interface SecuritiesUpdateDeps {
  getApi: () => MarketDataAPI | undefined;
  showToast: (message: string, type: ToastType) => void;
  reload: () => Promise<void>;
}

export function useSecuritiesUpdate(deps: SecuritiesUpdateDeps) {
  const updating = ref(false);

  async function update(): Promise<void> {
    if (updating.value) {
      return;
    }
    const api = deps.getApi();
    if (!api) {
      deps.showToast('行情库 API 不可用，请重启应用', 'error');
      return;
    }
    updating.value = true;
    startRefreshSession();
    let finalResult: SecuritiesRefreshResult = { success: false, error: '更新股票列表失败' };
    try {
      const result = await api.refreshSecurities();
      finalResult = result;
      if (!result.success) {
        deps.showToast(result.error ?? '更新股票列表失败', 'error');
        return;
      }
      await deps.reload();
      deps.showToast(
        `更新完成：名录 ${result.total ?? 0} 只，行业 ${result.industryUpdated ?? 0} 只`,
        'success'
      );
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      finalResult = { success: false, error: message };
      deps.showToast(message, 'error');
    } finally {
      finishRefreshSession(finalResult);
      updating.value = false;
    }
  }

  return { updating, update };
}
