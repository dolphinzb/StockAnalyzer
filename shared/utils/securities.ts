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

/**
 * 取一级行业名
 *
 * 东财 F10 返回三级全路径（如「食品饮料-饮料-白酒」），按 `-` 取第一段。
 * 无分隔符时整串即一级行业；空值/纯空白返回 null（不猜测行业）。
 */
export function primaryIndustry(industry: string | null | undefined): string | null {
  if (industry === null || industry === undefined) {
    return null;
  }
  const text = industry.trim();
  if (text === '') {
    return null;
  }
  const separator = text.indexOf('-');
  if (separator < 0) {
    return text;
  }
  const head = text.slice(0, separator).trim();
  return head === '' ? null : head;
}

/**
 * 判断两只标的是否同行业
 *
 * - 任一侧行业为空 → false（行业缺失不猜测、不做模糊匹配）
 * - `primary`（默认）：一级行业字符串相等
 * - `full`：行业原文整串相等
 */
export function isSameIndustry(
  left: string | null | undefined,
  right: string | null | undefined,
  level: 'primary' | 'full' = 'primary'
): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return false;
  }
  const a = left.trim();
  const b = right.trim();
  if (a === '' || b === '') {
    return false;
  }
  if (level === 'full') {
    return a === b;
  }
  const aPrimary = primaryIndustry(a);
  const bPrimary = primaryIndustry(b);
  return aPrimary !== null && aPrimary === bPrimary;
}
