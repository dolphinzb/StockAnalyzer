import { describe, expect, it, vi } from 'vitest';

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
  fetchSecurityIndustry,
  normalizeIndustry,
  pickF10IndustryField,
  toF10Code,
} from '../../electron/services/industryService';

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
