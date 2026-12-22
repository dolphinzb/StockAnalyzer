/**
 * 自选股买入/卖出阈值规则（纯函数，渲染层与主进程共用）
 *
 * 业务约定：
 * - 两项阈值同时为空表示未设置；
 * - 设置时必须成对、均为有限正数且卖出阈值 > 买入阈值；
 * - 开启监控时阈值必须为合法成对值。
 */
export type WatchlistThreshold = number | null | undefined;

export const THRESHOLD_PAIR_REQUIRED_MESSAGE = '买入阈值和卖出阈值需同时填写';
export const BUY_THRESHOLD_INVALID_MESSAGE = '买入阈值必须为大于 0 的数字';
export const SELL_THRESHOLD_INVALID_MESSAGE = '卖出阈值必须为大于 0 的数字';
export const THRESHOLD_ORDER_MESSAGE = '卖出阈值必须高于买入阈值';
export const MONITOR_THRESHOLD_REQUIRED_MESSAGE =
  '请先填写有效的买入阈值和卖出阈值（卖出阈值需高于买入阈值），再开启监控';

export function isEmptyThreshold(value: WatchlistThreshold): value is null | undefined {
  return value === null || value === undefined;
}

export function isValidPositiveThreshold(value: WatchlistThreshold): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function isValidThresholdPair(
  buy: WatchlistThreshold,
  sell: WatchlistThreshold
): boolean {
  return (
    isValidPositiveThreshold(buy) &&
    isValidPositiveThreshold(sell) &&
    sell > buy
  );
}

/**
 * 校验阈值成对规则；两项都为空视为合法并返回 null，否则返回错误文案
 */
export function thresholdPairError(
  buy: WatchlistThreshold,
  sell: WatchlistThreshold
): string | null {
  const buyEmpty = isEmptyThreshold(buy);
  const sellEmpty = isEmptyThreshold(sell);
  if (buyEmpty && sellEmpty) {
    return null;
  }
  if (buyEmpty || sellEmpty) {
    return THRESHOLD_PAIR_REQUIRED_MESSAGE;
  }
  if (!isValidPositiveThreshold(buy)) {
    return BUY_THRESHOLD_INVALID_MESSAGE;
  }
  if (!isValidPositiveThreshold(sell)) {
    return SELL_THRESHOLD_INVALID_MESSAGE;
  }
  if (sell <= buy) {
    return THRESHOLD_ORDER_MESSAGE;
  }
  return null;
}

/**
 * 校验最终阈值与监控状态组合；合法返回 null，否则返回错误文案
 */
export function validateThresholdState(
  buy: WatchlistThreshold,
  sell: WatchlistThreshold,
  monitorEnabled: boolean
): string | null {
  const pairError = thresholdPairError(buy, sell);
  if (pairError) {
    return pairError;
  }
  if (monitorEnabled && !isValidThresholdPair(buy, sell)) {
    return MONITOR_THRESHOLD_REQUIRED_MESSAGE;
  }
  return null;
}

/**
 * 现价相对阈值的展示高亮：仅对已设置的阈值比较，空阈值不参与
 */
export function getThresholdPriceHighlight(
  price: number | null | undefined,
  buy: WatchlistThreshold,
  sell: WatchlistThreshold
): 'price-sell' | 'price-buy' | '' {
  if (price === null || price === undefined) {
    return '';
  }
  if (typeof sell === 'number' && price >= sell) {
    return 'price-sell';
  }
  if (typeof buy === 'number' && price <= buy) {
    return 'price-buy';
  }
  return '';
}
