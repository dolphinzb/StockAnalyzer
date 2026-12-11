import { describe, expect, it } from 'vitest';
import {
  buildMarketKlineSearchQuery,
  buildMarketKlineUpdateRequest,
  shouldSyncPanelSelection,
} from '../../src/utils/marketKlineUpdatePanel';

describe('K 线更新面板纯逻辑', () => {
  it('单只搜索包含退市证券', () => {
    expect(buildMarketKlineSearchQuery('茅台')).toEqual({
      keyword: '茅台',
      status: 'all',
      page: 1,
      pageSize: 20,
    });
  });

  it('全市场请求携带在市/退市范围', () => {
    expect(
      buildMarketKlineUpdateRequest({
        scope: 'market',
        universe: 'delisted',
        selectedCode: '',
        startDate: '2024-01-01',
        endDate: '2024-01-31',
      })
    ).toEqual({
      scope: 'market',
      universe: 'delisted',
      startDate: '2024-01-01',
      endDate: '2024-01-31',
    });
  });

  it('单只请求不携带 universe', () => {
    expect(
      buildMarketKlineUpdateRequest({
        scope: 'stock',
        universe: 'delisted',
        selectedCode: '000002',
        startDate: '2024-01-01',
        endDate: '2024-01-31',
      })
    ).toEqual({
      scope: 'stock',
      stockCode: '000002',
      startDate: '2024-01-01',
      endDate: '2024-01-31',
    });
  });

  it('图表选中项为空时不覆盖面板当前选择', () => {
    expect(shouldSyncPanelSelection('600519', '贵州茅台', '', '')).toBe(false);
  });

  it('图表选中项变化时同步代码、名称与关键字', () => {
    expect(shouldSyncPanelSelection('', '', '000002', '万科A')).toBe(true);
    expect(shouldSyncPanelSelection('000002', '万科A', '000002', '万科B')).toBe(true);
    expect(shouldSyncPanelSelection('000002', '万科A', '000002', '万科A')).toBe(false);
  });
});
