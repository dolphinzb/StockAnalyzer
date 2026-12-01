import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildEastmoneySuspensionUrl,
  createEastmoneySuspensionProvider,
  normalizeSuspensionCode,
  normalizeSuspensionDate,
  parseEastmoneySuspensionPage,
  parseSuspensionRow,
} from '../../electron/services/marketSuspensionProvider';

const TRADE_DATE = '2026-11-24';

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    SECURITY_CODE: '600519',
    SECURITY_NAME_ABBR: '贵州茅台',
    SUSPEND_START_TIME: '2026-11-10 09:30:00',
    SUSPEND_END_TIME: '2026-11-15 15:00:00',
    PREDICT_RESUME_DATE: '2026-11-16 00:00:00',
    SUSPEND_REASON: '重大资产重组',
    ...overrides,
  };
}

function payload(data: unknown[], pages = 1, count = data.length): string {
  return JSON.stringify({ success: true, result: { data, pages, count } });
}

describe('停复牌字段归一化', () => {
  it('日期支持带时间、斜杠和紧凑格式', () => {
    expect(normalizeSuspensionDate('2026-11-10 09:30:00')).toBe('2026-11-10');
    expect(normalizeSuspensionDate('2026/11/10')).toBe('2026-11-10');
    expect(normalizeSuspensionDate('20261110')).toBe('2026-11-10');
    expect(normalizeSuspensionDate('2026-02-30')).toBeNull();
    expect(normalizeSuspensionDate('not-a-date')).toBeNull();
  });

  it('代码支持带市场前缀并归一为 6 位数字', () => {
    expect(normalizeSuspensionCode('600519')).toBe('600519');
    expect(normalizeSuspensionCode('SH600519')).toBe('600519');
    expect(normalizeSuspensionCode('000001.SZ')).toBe('000001');
    expect(normalizeSuspensionCode('123')).toBeNull();
  });
});

describe('停复牌单行解析', () => {
  it('解析停牌起始日、最后停牌日、预计复牌和原因', () => {
    const event = parseSuspensionRow(row(), TRADE_DATE);
    expect(event).toEqual({
      code: '600519',
      suspendDate: '2026-11-10',
      expectedResumeDate: '2026-11-16',
      actualResumeDate: null,
      lastSuspendedDate: '2026-11-15',
      reason: '重大资产重组',
      sourceUpdatedAt: null,
    });
  });

  it('停牌期限文本不会被当成预计复牌日', () => {
    const event = parseSuspensionRow(
      row({ PREDICT_RESUME_DATE: null, SUSPEND_EXPIRE: '连续停牌' }),
      TRADE_DATE
    );
    expect(event?.expectedResumeDate).toBeNull();
  });

  it('未来截止日不写入实际复牌日', () => {
    const event = parseSuspensionRow(
      row({ SUSPEND_END_TIME: '2026-12-01 15:00:00', PREDICT_RESUME_DATE: null }),
      TRADE_DATE
    );
    expect(event?.actualResumeDate).toBeNull();
    expect(event?.lastSuspendedDate).toBe('2026-12-01');
  });

  it('非法代码、非法日期和未来停牌起始日被跳过', () => {
    expect(parseSuspensionRow(row({ SECURITY_CODE: '123' }), TRADE_DATE)).toBeNull();
    expect(parseSuspensionRow(row({ SUSPEND_START_TIME: '2026-02-30' }), TRADE_DATE)).toBeNull();
    expect(parseSuspensionRow(row({ SUSPEND_START_TIME: '2026-11-25' }), TRADE_DATE)).toBeNull();
  });

  it('截止日早于停牌日时丢弃截止日', () => {
    const event = parseSuspensionRow(
      row({ SUSPEND_END_TIME: '2026-11-09 15:00:00', PREDICT_RESUME_DATE: null }),
      TRADE_DATE
    );
    expect(event?.actualResumeDate).toBeNull();
    expect(event?.lastSuspendedDate).toBeNull();
    expect(event?.expectedResumeDate).toBeNull();
  });
});

describe('停复牌分页解析', () => {
  it('合法空快照返回空数组', () => {
    const parsed = parseEastmoneySuspensionPage(payload([]), TRADE_DATE);
    expect(parsed).toEqual({ events: [], pages: 1, count: 0, rowCount: 0 });
  });

  it('响应缺少 result 或不是 JSON 时抛错', () => {
    expect(() => parseEastmoneySuspensionPage('not json', TRADE_DATE)).toThrow();
    expect(() => parseEastmoneySuspensionPage(JSON.stringify({ success: false }), TRADE_DATE)).toThrow();
    expect(() =>
      parseEastmoneySuspensionPage(JSON.stringify({ result: { data: null } }), TRADE_DATE)
    ).toThrow();
  });

  it('构造的 URL 包含日期过滤与分页参数', () => {
    const url = buildEastmoneySuspensionUrl('2026-11-24', 2, 500);
    expect(url).toContain('reportName=RPT_CUSTOM_SUSPEND_DATA_INTERFACE');
    expect(url).toContain('pageNumber=2');
    expect(url).toContain('pageSize=500');
    const decoded = decodeURIComponent(url);
    expect(decoded).toContain('MARKET="全部"');
    expect(decoded).toContain("DATETIME='2026-11-24'");
  });
});

describe('真实响应 fixture：东财按日停复牌报表', () => {
  const fixture24 = readFileSync(
    new URL('../fixtures/eastmoney-tfp-2026-11-24.json', import.meta.url),
    'utf-8'
  );
  const fixture25 = readFileSync(
    new URL('../fixtures/eastmoney-tfp-2026-11-25.json', import.meta.url),
    'utf-8'
  );

  type RawResponse = { result: { data: Array<Record<string, unknown>>; count: number } };

  it('DATETIME 生效：当日复牌股仍在当日报表中，次日报表中消失', () => {
    const raw24 = JSON.parse(fixture24) as RawResponse;
    const raw25 = JSON.parse(fixture25) as RawResponse;
    expect(raw24.result.count).toBe(22);
    expect(raw25.result.count).toBe(16);

    const codes24 = new Set(raw24.result.data.map(row => row.SECURITY_CODE));
    const codes25 = new Set(raw25.result.data.map(row => row.SECURITY_CODE));
    const gone = Array.from(codes24).filter(code => !codes25.has(code));
    expect(gone.sort()).toEqual(['000635', '000892', '002872', '300500', '603580', '688798']);
    const resumed24 = raw24.result.data.filter(
      row => String(row.PREDICT_RESUME_DATE).startsWith(TRADE_DATE)
    );
    expect(resumed24.map(row => row.SECURITY_CODE).sort()).toEqual(gone.sort());

    // 未来已公告停牌在两日报表里都存在
    expect(codes25.has('603213')).toBe(true);
    expect(codes25.has('688496')).toBe(true);
  });

  it('解析当日报表的停牌起止与未来停牌过滤', () => {
    const parsed = parseEastmoneySuspensionPage(fixture24, TRADE_DATE);
    expect(parsed.rowCount).toBe(22);
    expect(parsed.pages).toBe(1);
    // 11 条未来停牌（起始日 > 2026-11-24）由 parseSuspensionRow 过滤
    expect(parsed.events).toHaveLength(11);
    const byCode = new Map(parsed.events.map(event => [event.code, event]));
    expect(byCode.has('603213')).toBe(false);
    expect(byCode.get('000635')?.suspendDate).toBe('2026-11-13');
    expect(byCode.get('000635')?.lastSuspendedDate).toBe('2026-11-23');
    expect(byCode.get('000635')?.actualResumeDate).toBeNull();
    expect(byCode.get('688496')?.suspendDate).toBe('2026-09-11');

    const next = parseEastmoneySuspensionPage(fixture25, '2026-11-25');
    expect(next.events.map(event => event.code)).not.toContain('000635');
  });
});

describe('东财停复牌适配器', () => {
  it('按分页取完并去重', async () => {
    const requests: string[] = [];
    const provider = createEastmoneySuspensionProvider({
      fetchText: async request => {
        requests.push(request.url);
        const page = new URL(request.url).searchParams.get('pageNumber');
        if (page === '1') {
          return payload([row()], 2, 2);
        }
        return payload([row({ SECURITY_CODE: '000001', SUSPEND_START_TIME: '2026-11-20' })]);
      },
    });

    const snapshot = await provider.fetchByDate(TRADE_DATE);
    expect(snapshot.complete).toBe(true);
    expect(snapshot.events).toHaveLength(2);
    expect(requests).toHaveLength(2);
    expect(provider.snapshotMode).toBe('snapshot');
  });

  it('接口声明数量与实际返回不一致时抛错', async () => {
    const provider = createEastmoneySuspensionProvider({
      fetchText: async () => payload([row()], 1, 2),
    });
    await expect(provider.fetchByDate(TRADE_DATE)).rejects.toThrow('不完整');
  });

  it('被过滤的未来停牌仍计入接口完整性行数', async () => {
    const provider = createEastmoneySuspensionProvider({
      fetchText: async () =>
        payload([row({ SUSPEND_START_TIME: '2026-11-25 09:30:00' })], 1, 1),
    });
    const snapshot = await provider.fetchByDate(TRADE_DATE);
    expect(snapshot.complete).toBe(true);
    expect(snapshot.events).toHaveLength(0);
  });

  it('分页超过上限时抛错', async () => {
    const provider = createEastmoneySuspensionProvider({
      fetchText: async () => payload([], 2, 0),
      maxPages: 1,
    });
    await expect(provider.fetchByDate(TRADE_DATE)).rejects.toThrow('分页超过上限');
  });
});
