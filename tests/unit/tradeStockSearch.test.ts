import { describe, expect, it } from 'vitest';
import type { SecuritiesDirectoryItem } from '../../shared/types';
import {
  buildTradeSecuritySearchQuery,
  pickSecurityCandidate,
  TRADE_SECURITY_CANDIDATE_LIMIT,
} from '../../src/utils/tradeStockSearch';

function security(
  code: string,
  name: string,
  overrides: Partial<SecuritiesDirectoryItem> = {}
): SecuritiesDirectoryItem {
  return {
    code,
    name,
    exchange: 'SH',
    type: 'STOCK',
    industry: null,
    listDate: null,
    delistDate: null,
    isActive: true,
    codeSource: 'FULL',
    ...overrides,
  };
}

describe('交易录入证券检索纯逻辑', () => {
  describe('buildTradeSecuritySearchQuery', () => {
    it('去除首尾空白并固定使用含退市的首页候选', () => {
      expect(buildTradeSecuritySearchQuery('  茅台  ')).toEqual({
        keyword: '茅台',
        status: 'all',
        page: 1,
        pageSize: 20,
      });
    });

    it('候选条数上限常量为 20', () => {
      expect(TRADE_SECURITY_CANDIDATE_LIMIT).toBe(20);
      expect(buildTradeSecuritySearchQuery('6005').pageSize).toBe(
        TRADE_SECURITY_CANDIDATE_LIMIT
      );
    });

    it('空白关键字不被转成未定义', () => {
      expect(buildTradeSecuritySearchQuery('   ').keyword).toBe('');
    });
  });

  describe('pickSecurityCandidate', () => {
    it('代码完全相等优先于其它候选', () => {
      const items = [
        security('600519', '贵州茅台'),
        security('600518', '康美药业'),
        security('600520', '三佳科技'),
      ];
      expect(pickSecurityCandidate(items, '600519')?.name).toBe('贵州茅台');
    });

    it('比较前去除关键字首尾空白', () => {
      const items = [security('600519', '贵州茅台'), security('600518', '康美药业')];
      expect(pickSecurityCandidate(items, ' 600519 ')?.code).toBe('600519');
    });

    it('唯一候选且代码不同时采用该候选', () => {
      const items = [security('600519', '贵州茅台')];
      expect(pickSecurityCandidate(items, '贵州茅台')?.code).toBe('600519');
    });

    it('多候选且无代码完全相等时不擅自选择', () => {
      const items = [security('600519', '贵州茅台'), security('600518', '康美药业')];
      expect(pickSecurityCandidate(items, '银行')).toBeNull();
    });

    it('无候选时返回 null', () => {
      expect(pickSecurityCandidate([], '600519')).toBeNull();
    });

    it('空白关键字返回 null', () => {
      expect(pickSecurityCandidate([security('600519', '贵州茅台')], '   ')).toBeNull();
    });

    it('退市证券作为唯一候选时同样可选', () => {
      const items = [security('600001', '邯郸钢铁', { isActive: false, delistDate: '2010-01-01' })];
      expect(pickSecurityCandidate(items, '邯郸钢铁')?.isActive).toBe(false);
    });
  });
});
