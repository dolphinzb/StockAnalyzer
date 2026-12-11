import { describe, expect, it, vi } from 'vitest';
import {
  buildSohuHistoryUrl,
  buildSohuHistoryUrls,
  createSohuKlineClient,
  decodeSohuResponseBody,
  parseSohuHistory,
  parseSohuHistoryBatch,
  previousYmd,
  toSohuCode,
} from '../../electron/services/sohuKlineClient';

function responseBytes(payload: unknown): ArrayBuffer {
  return new TextEncoder().encode(JSON.stringify(payload)).buffer as ArrayBuffer;
}

const AMPLE_RESPONSE = [
  {
    status: 0,
    code: 'cn_600519',
    hq: [
      ['2025-01-03', '9', '9', '0.5', '5.88%', '9', '9', '100', '100', '1%', 'ignored'],
      ['2025-01-02', '10', '10', '0', '0%', '10', '10', '100', '100', '1%'],
    ],
  },
];

describe('搜狐 K 线客户端', () => {
  it('转换 sh/sz/bj 前缀为 cn_ 代码', () => {
    expect(toSohuCode('sh600519')).toBe('cn_600519');
    expect(toSohuCode('sz000001')).toBe('cn_000001');
    expect(toSohuCode('bj920819')).toBe('cn_920819');
  });

  it('构造包含周期与排序的 URL', () => {
    const url = buildSohuHistoryUrl('cn_600519', '20250102', '20250103');
    expect(url).toContain('code=cn_600519');
    expect(url).toContain('start=20250102');
    expect(url).toContain('end=20250103');
    expect(url).toContain('period=d');
    expect(url).toContain('order=A');
    expect(url).toContain('stat=0');
    expect(url).toContain('rt=json');
  });

  it('计算上一个自然日', () => {
    expect(previousYmd('20250101')).toBe('20241231');
    expect(previousYmd('20250301')).toBe('20250228');
  });

  it('按 GBK 解码响应体', () => {
    const bytes = Uint8Array.from([0xc4, 0xe3, 0xba, 0xc3]).buffer as ArrayBuffer;
    expect(decodeSohuResponseBody(bytes)).toBe('你好');
  });

  it('解析字段、百分比、成交额单位并按日期升序去重', () => {
    const bars = parseSohuHistory(JSON.stringify(AMPLE_RESPONSE));
    expect(bars).toHaveLength(2);
    expect(bars[0].date).toBe('2025-01-02');
    expect(bars[0].close).toBe(10);
    expect(bars[0].change).toBe(0);
    expect(bars[0].changePercent).toBe(0);
    expect(bars[0].amount).toBe(1000000);
    expect(bars[0].turnoverRate).toBe(1);
    expect(bars[1].amplitude).not.toBeNull();
  });

  it('状态非 0 时解析失败', () => {
    expect(() => parseSohuHistory(JSON.stringify([{ status: 1, code: 'cn_600519', hq: [] }]))).toThrow();
  });

  it('non-existent 响应视为空数据', () => {
    expect(
      parseSohuHistory(
        JSON.stringify([{ status: 2, msg: 'cn_000003 non-existent', code: 'cn_000003' }])
      )
    ).toEqual([]);
  });

  it('同一区间重复请求复用缓存（重试/并发去重）', async () => {
    const fetchBytes = vi.fn(async () => responseBytes(AMPLE_RESPONSE));
    const client = createSohuKlineClient({ fetchBytes });

    const [first, second] = await Promise.all([
      client.getHistoryKline('sh600519', {
        period: 'daily',
        adjust: '',
        startDate: '20250102',
        endDate: '20250103',
      }),
      client.getHistoryKline('sh600519', {
        period: 'daily',
        adjust: '',
        startDate: '20250102',
        endDate: '20250103',
      }),
    ]);

    expect(fetchBytes).toHaveBeenCalledTimes(1);
    expect(first).toEqual(second);
  });

  it('raw 增量只请求传入区间', async () => {
    const fetchBytes = vi.fn(async () => responseBytes(AMPLE_RESPONSE));
    const client = createSohuKlineClient({ fetchBytes });

    await client.getHistoryKline('sh600519', {
      period: 'daily',
      adjust: '',
      startDate: '20250102',
      endDate: '20250103',
    });

    const url = String(fetchBytes.mock.calls[0][0]);
    expect(url).toContain('start=20250102');
    expect(url).toContain('end=20250103');
  });

  it('复权请求显式报错，避免为复权类型重复下载全历史', async () => {
    const fetchBytes = vi.fn(async () => responseBytes(AMPLE_RESPONSE));
    const client = createSohuKlineClient({ fetchBytes });

    await expect(
      client.getHistoryKline('sh600519', {
        period: 'daily',
        adjust: 'qfq',
        startDate: '20250102',
        endDate: '20250103',
      })
    ).rejects.toThrow('SOHU_UNSUPPORTED_ADJUST');
    expect(fetchBytes).not.toHaveBeenCalled();
  });

  it('构造多 code 的批量 URL', () => {
    const url = buildSohuHistoryUrls(['cn_600519', 'cn_000001'], '20250102', '20250103');
    expect(url).toContain('code=cn_600519%2Ccn_000001');
    expect(url).toContain('period=d');
    expect(url).toContain('rt=json');
  });

  it('批量解析按 code 分组，不合并不同证券的 hq', () => {
    const payload = [
      ...AMPLE_RESPONSE,
      {
        status: 0,
        code: 'cn_000001',
        hq: [['2025-01-02', '11', '11', '0', '0%', '11', '11', '100', '100', '1%']],
      },
    ];
    const parsed = parseSohuHistoryBatch(JSON.stringify(payload));
    expect(parsed.size).toBe(2);
    expect(parsed.get('cn_600519')).toHaveLength(2);
    expect(parsed.get('cn_000001')).toHaveLength(1);
    expect(parsed.get('cn_000001')?.[0].close).toBe(11);
  });

  it('空对象响应与 non-existent 条目视为无数据', () => {
    expect(parseSohuHistoryBatch('{}').size).toBe(0);
    const parsed = parseSohuHistoryBatch(
      JSON.stringify([{ status: 2, msg: 'cn_000003 non-existent', code: 'cn_000003' }])
    );
    expect(parsed.size).toBe(0);
  });

  it('批量解析跳过异常条目并保留其它证券数据', () => {
    const payload = [
      { status: 1, code: 'cn_600519', hq: [] },
      {
        status: 0,
        code: 'cn_000001',
        hq: [['2025-01-02', '11', '11', '0', '0%', '11', '11', '100', '100', '1%']],
      },
    ];
    const skipped: string[] = [];
    const parsed = parseSohuHistoryBatch(JSON.stringify(payload), code => skipped.push(code));

    expect(parsed.has('cn_600519')).toBe(false);
    expect(parsed.get('cn_000001')).toHaveLength(1);
    expect(skipped).toEqual(['cn_600519']);
  });

  it('批量接口一次请求返回按证券映射的结果，缺失 code 返回空数组', async () => {
    const fetchBytes = vi.fn(async () => responseBytes(AMPLE_RESPONSE));
    const client = createSohuKlineClient({ fetchBytes });

    const result = await client.getHistoryKlines(['sh600519', 'sz000001'], {
      period: 'daily',
      adjust: '',
      startDate: '20250102',
      endDate: '20250103',
    });

    expect(fetchBytes).toHaveBeenCalledTimes(1);
    expect(String(fetchBytes.mock.calls[0][0])).toContain('code=cn_600519%2Ccn_000001');
    expect(result.get('sh600519')).toHaveLength(2);
    expect(result.get('sz000001')).toEqual([]);
  });
});
