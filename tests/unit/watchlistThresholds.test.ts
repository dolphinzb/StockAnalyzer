import { describe, expect, it } from 'vitest';
import {
  BUY_THRESHOLD_INVALID_MESSAGE,
  MONITOR_THRESHOLD_REQUIRED_MESSAGE,
  SELL_THRESHOLD_INVALID_MESSAGE,
  THRESHOLD_ORDER_MESSAGE,
  THRESHOLD_PAIR_REQUIRED_MESSAGE,
  getThresholdPriceHighlight,
  isEmptyThreshold,
  isValidThresholdPair,
  thresholdPairError,
  validateThresholdState,
} from '../../shared/utils/watchlistThresholds';
import { formatPrice } from '../../src/utils/formatPrice';

describe('自选股阈值规则纯函数', () => {
  it('识别空阈值', () => {
    expect(isEmptyThreshold(null)).toBe(true);
    expect(isEmptyThreshold(undefined)).toBe(true);
    expect(isEmptyThreshold(0)).toBe(false);
    expect(isEmptyThreshold(10)).toBe(false);
  });

  it('成对规则：都空或均为正数且卖出高于买入', () => {
    expect(thresholdPairError(null, null)).toBeNull();
    expect(thresholdPairError(undefined, undefined)).toBeNull();
    expect(thresholdPairError(10, 20)).toBeNull();
    expect(thresholdPairError(10, null)).toBe(THRESHOLD_PAIR_REQUIRED_MESSAGE);
    expect(thresholdPairError(null, 20)).toBe(THRESHOLD_PAIR_REQUIRED_MESSAGE);
    expect(thresholdPairError(0, 20)).toBe(BUY_THRESHOLD_INVALID_MESSAGE);
    expect(thresholdPairError(-1, 20)).toBe(BUY_THRESHOLD_INVALID_MESSAGE);
    expect(thresholdPairError(Number.NaN, 20)).toBe(BUY_THRESHOLD_INVALID_MESSAGE);
    expect(thresholdPairError(10, 0)).toBe(SELL_THRESHOLD_INVALID_MESSAGE);
    expect(thresholdPairError(10, Infinity)).toBe(SELL_THRESHOLD_INVALID_MESSAGE);
    expect(thresholdPairError(20, 10)).toBe(THRESHOLD_ORDER_MESSAGE);
    expect(thresholdPairError(20, 20)).toBe(THRESHOLD_ORDER_MESSAGE);
  });

  it('开启监控要求合法成对阈值并给出提示文案', () => {
    expect(validateThresholdState(null, null, false)).toBeNull();
    expect(validateThresholdState(10, 20, true)).toBeNull();
    expect(validateThresholdState(null, null, true)).toBe(MONITOR_THRESHOLD_REQUIRED_MESSAGE);
    expect(validateThresholdState(10, null, true)).toBe(THRESHOLD_PAIR_REQUIRED_MESSAGE);
    expect(validateThresholdState(20, 10, true)).toBe(THRESHOLD_ORDER_MESSAGE);
    expect(isValidThresholdPair(10, 20)).toBe(true);
    expect(isValidThresholdPair(null, null)).toBe(false);
    expect(isValidThresholdPair(10, null)).toBe(false);
    expect(isValidThresholdPair(20, 10)).toBe(false);
  });

  it('空阈值时价格不高亮，完整阈值保持原高亮规则', () => {
    expect(getThresholdPriceHighlight(null, 10, 20)).toBe('');
    expect(getThresholdPriceHighlight(10, null, null)).toBe('');
    expect(getThresholdPriceHighlight(9, 10, 20)).toBe('price-buy');
    expect(getThresholdPriceHighlight(10, 10, 20)).toBe('price-buy');
    expect(getThresholdPriceHighlight(15, 10, 20)).toBe('');
    expect(getThresholdPriceHighlight(20, 10, 20)).toBe('price-sell');
    expect(getThresholdPriceHighlight(25, null, 20)).toBe('price-sell');
  });

  it('空阈值价格格式化为占位符', () => {
    expect(formatPrice(null)).toBe('-');
    expect(formatPrice(undefined)).toBe('-');
  });
});
