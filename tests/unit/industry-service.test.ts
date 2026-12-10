import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: () => '',
  },
}));

vi.mock('electron-log', () => ({
  default: {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  },
}));

import {
  executeMarket,
  openMarketDatabase,
  queryMarketRows,
  type MarketDatabase,
} from '../../electron/marketDatabase';
import {
  fetchSecurityIndustry,
  normalizeIndustry,
  pickF10IndustryField,
  refreshIndustriesDirect,
  toF10Code,
} from '../../electron/services/industryService';
import {
  getSecurityIndustry,
  saveSecurities,
  type MarketSecurityInput,
} from '../../electron/services/marketRepository';

let db: MarketDatabase;

function security(code: string, name: string): MarketSecurityInput {
  return {
    code,
    exchange: code.startsWith('6') ? 'SH' : 'SZ',
    name,
    listDate: '2000-01-01',
    delistDate: null,
    isActive: true,
    codeSource: 'sdk_active',
    fetchedAt: 1,
  };
}

beforeEach(() => {
  db = openMarketDatabase(':memory:', true);
  saveSecurities(db, [
    security('600519', '贵州茅台'),
    security('000001', '平安银行'),
    security('600000', '浦发银行'),
    security('510050', '50ETF'),
  ]);
  executeMarket(
    `UPDATE securities SET industry = ?, industry_source = ?, industry_synced_at = ? WHERE code = ?`,
    ['已有行业', 'eastmoney-f10', 1, '600000'],
    db
  );
});

afterEach(() => {
  db.close();
});

describe('行业值规范化', () => {
  it('保留有效行业原文（F10 返回三级全路径）', () => {
    expect(normalizeIndustry('食品饮料-饮料-白酒')).toBe('食品饮料-饮料-白酒');
    expect(normalizeIndustry('  半导体  ')).toBe('半导体');
  });

  it('空串与占位值一律视为无行业', () => {
    for (const raw of ['', '   ', '-', '--', '—', '无', '暂无', '未知', 'N/A', 'NA']) {
      expect(normalizeIndustry(raw)).toBeNull();
    }
  });

  it('null 与 undefined 视为无行业', () => {
    expect(normalizeIndustry(null)).toBeNull();
    expect(normalizeIndustry(undefined)).toBeNull();
  });

  it('压缩内部连续空白', () => {
    expect(normalizeIndustry('食品   饮料')).toBe('食品 饮料');
  });
});

describe('F10 代码映射', () => {
  it('沪市使用 sh 前缀', () => {
    expect(toF10Code('600519', 'SH')).toBe('sh600519');
  });

  it('深市使用 sz 前缀', () => {
    expect(toF10Code('000001', 'SZ')).toBe('sz000001');
  });

  it('北交所使用 bj 前缀', () => {
    expect(toF10Code('830799', 'BJ')).toBe('bj830799');
  });
});

describe('行业字段提取', () => {
  it('取 jbzl 首条的 EM2016', () => {
    expect(pickF10IndustryField({ jbzl: [{ EM2016: '食品饮料-饮料-白酒' }] })).toBe(
      '食品饮料-饮料-白酒'
    );
  });

  it('jbzl 存在但首条为空对象时返回 undefined', () => {
    expect(pickF10IndustryField({ jbzl: [{}] })).toBeUndefined();
  });

  it('结构缺失时返回 undefined', () => {
    expect(pickF10IndustryField({ jbzl: [] })).toBeUndefined();
    expect(pickF10IndustryField({ fxxg: [] })).toBeUndefined();
    expect(pickF10IndustryField(null)).toBeUndefined();
  });
});

describe('拉取单只标的行业', () => {
  it('成功时返回规范化后的行业原文', async () => {
    const fetchText = vi.fn().mockResolvedValue(
      JSON.stringify({ jbzl: [{ EM2016: '食品饮料-饮料-白酒' }] })
    );
    const outcome = await fetchSecurityIndustry({ fetchText }, '600519', 'SH');
    expect(outcome).toEqual({ status: 'success', industry: '食品饮料-饮料-白酒' });
  });

  it('接口返回空行业时标记 skipped', async () => {
    const fetchText = vi.fn().mockResolvedValue(JSON.stringify({ jbzl: [{ EM2016: '' }] }));
    const outcome = await fetchSecurityIndustry({ fetchText }, '000001', 'SZ');
    expect(outcome.status).toBe('skipped');
  });

  it('非 JSON 响应抛错以便重试', async () => {
    const fetchText = vi.fn().mockResolvedValue('<html>blocked</html>');
    await expect(fetchSecurityIndustry({ fetchText }, '600519', 'SH')).rejects.toThrow('不是合法 JSON');
  });

  it('缺少 jbzl 结构视为临时失败而非无行业', async () => {
    const fetchText = vi.fn().mockResolvedValue(JSON.stringify({ fxxg: [] }));
    await expect(fetchSecurityIndustry({ fetchText }, '600519', 'SH')).rejects.toThrow('缺少 jbzl');
  });

  it('缺少 EM2016 字段视为临时失败而非无行业', async () => {
    const fetchText = vi.fn().mockResolvedValue(JSON.stringify({ jbzl: [{ CORPROFILE: 'x' }] }));
    await expect(fetchSecurityIndustry({ fetchText }, '600519', 'SH')).rejects.toThrow('EM2016');
  });

  it('请求 F10 地址并携带 Referer 与 UA', async () => {
    const fetchText = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ jbzl: [{ EM2016: '银行-银行-银行' }] }));
    await fetchSecurityIndustry({ fetchText }, '000001', 'SZ');
    const request = fetchText.mock.calls[0][0] as { url: string; headers: Record<string, string> };
    expect(request.url).toContain('emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/PageAjax');
    expect(request.url).toContain('code=sz000001');
    expect(request.headers.Referer).toContain('sz000001');
    expect(request.headers['User-Agent']).toBeTruthy();
  });
});

describe('直连补齐缺失行业', () => {
  it('只请求行业为空的个股，确认无行业不写状态且不中断', async () => {
    const fetchText = vi.fn(async (request: { url: string }) => {
      if (request.url.includes('sh600519')) {
        return JSON.stringify({ jbzl: [{ EM2016: '食品饮料-饮料-白酒' }] });
      }
      if (request.url.includes('sz000001')) {
        return JSON.stringify({ jbzl: [{ EM2016: '' }] });
      }
      throw new Error(`非预期请求：${request.url}`);
    });

    const onProgress = vi.fn();
    const written = await refreshIndustriesDirect(db, { fetchText }, {
      limiter: { sleep: async () => {}, random: () => 0 },
      onProgress,
    });

    expect(written).toBe(1);
    expect(onProgress.mock.calls).toEqual([
      [0, 2],
      [1, 2],
      [2, 2],
    ]);
    expect(getSecurityIndustry(db, '600519')).toMatchObject({
      industry: '食品饮料-饮料-白酒',
      source: 'eastmoney-f10',
    });
    expect(getSecurityIndustry(db, '000001')?.industry).toBeNull();
    expect(getSecurityIndustry(db, '600000')?.industry).toBe('已有行业');
    expect(fetchText.mock.calls.some(([request]) => request.url.includes('510050'))).toBe(false);
    expect(queryMarketRows('SELECT COUNT(*) FROM security_industry_sync_state', [], db)[0][0]).toBe(0);
  });
});
