import type { SecuritiesDirectoryItem, SecuritiesDirectoryQuery } from '../../shared/types';

/** 交易录入候选查询的返回条数上限（IPC 侧 pageSize 上限为 200） */
export const TRADE_SECURITY_CANDIDATE_LIMIT = 20;

/**
 * 交易录入的证券检索入参。
 *
 * `status: 'all'` 让退市证券也能被选到 —— 历史交易补录可能涉及已退市标的。
 */
export function buildTradeSecuritySearchQuery(keyword: string): SecuritiesDirectoryQuery {
  return {
    keyword: keyword.trim(),
    status: 'all',
    page: 1,
    pageSize: TRADE_SECURITY_CANDIDATE_LIMIT,
  };
}

/**
 * 从候选里挑出应当自动回填的那一条。
 *
 * 1. 代码完全相等优先（用户输入的就是代码）；
 * 2. 只有唯一候选时才采用（用户按名称检索）；
 * 3. 多条候选时返回 null：不擅自改写用户输入，把选择权留给候选列表。
 */
export function pickSecurityCandidate(
  items: readonly SecuritiesDirectoryItem[],
  keyword: string
): SecuritiesDirectoryItem | null {
  const normalized = keyword.trim();
  if (normalized === '') {
    return null;
  }
  const exact = items.find(item => item.code === normalized);
  if (exact) {
    return exact;
  }
  return items.length === 1 ? items[0] : null;
}
