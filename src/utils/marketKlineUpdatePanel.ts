import type {
  MarketKlineUpdateRequest,
  MarketKlineUpdateScope,
  MarketKlineUpdateUniverse,
  SecuritiesDirectoryQuery,
} from '../../shared/types';

/** 单只更新面板的候选查询：包含退市证券 */
export function buildMarketKlineSearchQuery(keyword: string): SecuritiesDirectoryQuery {
  return { keyword, status: 'all', page: 1, pageSize: 20 };
}

export interface MarketKlineUpdateRequestInput {
  scope: MarketKlineUpdateScope;
  universe: MarketKlineUpdateUniverse;
  selectedCode: string;
  startDate: string;
  endDate: string;
}

/** 按范围构造 IPC 请求：universe 只在全市场范围传递 */
export function buildMarketKlineUpdateRequest(
  input: MarketKlineUpdateRequestInput
): MarketKlineUpdateRequest {
  if (input.scope === 'stock') {
    return {
      scope: 'stock',
      stockCode: input.selectedCode,
      startDate: input.startDate,
      endDate: input.endDate,
    };
  }
  return {
    scope: 'market',
    universe: input.universe,
    startDate: input.startDate,
    endDate: input.endDate,
  };
}

/** 图表页选中项是否应该同步到更新面板；空选中不覆盖用户当前选择 */
export function shouldSyncPanelSelection(
  currentCode: string,
  currentName: string,
  nextCode: string,
  nextName: string
): boolean {
  if (nextCode === '') {
    return false;
  }
  return nextCode !== currentCode || (nextName !== '' && nextName !== currentName);
}
