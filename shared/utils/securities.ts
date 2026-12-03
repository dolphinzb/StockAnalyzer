/**
 * 证券类型识别工具
 *
 * 根据代码前缀判断是否为场内基金（ETF / LOF / 货币基金等）。
 * 场内基金交易价格精确到厘（3 位小数），且免印花税、免过户费，佣金通常免最低 5 元。
 *
 * 号段规则：
 * - 5xxxxx：上交所基金（50 LOF/封闭、508 REITs、51 ETF、52/55 货币与债券 ETF、
 *   53/56 行业与宽基 ETF、58 科创板ETF）
 * - 1[568]xxx：深交所基金（15/16 ETF·LOF、18 封闭式基金/REITs）
 * 上交所 5 开头不存在股票；A 股股票代码以 60/68(沪)、00/30(深) 开头，不会与本规则冲突。
 */
export function isFund(stockCode: string): boolean {
  return /^(5\d|1[568])/.test(stockCode);
}
