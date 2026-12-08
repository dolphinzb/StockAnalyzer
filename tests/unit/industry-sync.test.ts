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

// 退避置零，避免失败用例等真实定时器
vi.mock('../../electron/services/marketSyncPolicy', async importOriginal => {
  const actual = await importOriginal<typeof import('../../electron/services/marketSyncPolicy')>();
  return { ...actual, computeBackoffDelay: () => 0 };
});

import { openMarketDatabase, queryMarketRows, type MarketDatabase } from '../../electron/marketDatabase';
import { saveSecurities } from '../../electron/services/marketRepository';
import {
  cancelIndustrySync,
  getIndustrySyncSnapshot,
  syncIndustries,
} from '../../electron/services/industryService';

let db: MarketDatabase;

beforeEach(() => {
  db = openMarketDatabase(':memory:', false);
});

afterEach(() => {
  db.close();
});

function seed(codes: string[]): void {
  saveSecurities(
    db,
    codes.map((code, index) => ({
      code,
      exchange: code.startsWith('6') ? 'SH' : 'SZ',
      name: `测试${index}`,
      listDate: null,
      delistDate: null,
      isActive: true,
      codeSource: 'sse_name',
      fetchedAt: 1_700_000_000,
    }))
  );
}

function industryOf(code: string): string | null {
  const row = queryMarketRows('SELECT industry FROM securities WHERE code = ?', [code], db)[0];
  return row ? (row[0] as string | null) : null;
}

function stateOf(code: string): { status: string; retryCount: number } | null {
  const row = queryMarketRows(
    'SELECT status, retry_count FROM security_industry_sync_state WHERE code = ?',
    [code],
    db
  )[0];
  return row ? { status: String(row[0]), retryCount: Number(row[1]) } : null;
}

function respond(map: Record<string, string>): ReturnType<typeof vi.fn> {
  return vi.fn(async (request: { url: string }) => {
    const code = /code=[a-z]{2}(\d+)/.exec(request.url)?.[1] ?? '';
    const value = map[code];
    if (value === undefined) {
      throw new Error(`未知标的 ${code}`);
    }
    return JSON.stringify({ jbzl: [{ EM2016: value }] });
  });
}

describe('行业同步流程', () => {
  it('写入行业并把状态标记为 success', async () => {
    seed(['600519', '000001']);
    await syncIndustries(
      db,
      { fetchText: respond({ '600519': '食品饮料-饮料-白酒', '000001': '银行-银行-银行' }) },
      { rps: 20 }
    );

    expect(industryOf('600519')).toBe('食品饮料-饮料-白酒');
    expect(industryOf('000001')).toBe('银行-银行-银行');
    expect(stateOf('600519')?.status).toBe('success');
  });

  it('missing 模式跳过已成功的标的', async () => {
    seed(['600519']);
    const first = respond({ '600519': '食品饮料-饮料-白酒' });
    await syncIndustries(db, { fetchText: first }, { rps: 20 });
    expect(first).toHaveBeenCalledTimes(1);

    const second = respond({ '600519': '食品饮料-饮料-白酒' });
    await syncIndustries(db, { fetchText: second }, { rps: 20 });
    expect(second).not.toHaveBeenCalled();
  });

  it('all 模式重刷已成功的标的', async () => {
    seed(['600519']);
    await syncIndustries(db, { fetchText: respond({ '600519': '食品饮料-饮料-白酒' }) }, { rps: 20 });

    const again = respond({ '600519': '食品饮料-饮料-其他' });
    await syncIndustries(db, { fetchText: again }, { mode: 'all', rps: 20 });
    expect(again).toHaveBeenCalledTimes(1);
    expect(industryOf('600519')).toBe('食品饮料-饮料-其他');
  });

  it('空行业记为 skipped 且不写入行业值', async () => {
    seed(['600001']);
    await syncIndustries(db, { fetchText: respond({ '600001': '' }) }, { rps: 20 });

    expect(industryOf('600001')).toBeNull();
    expect(stateOf('600001')?.status).toBe('skipped');
  });

  it('场内基金不参与行业同步', async () => {
    seed(['510300']);
    const fetchText = respond({ '510300': '银行-银行-银行' });
    await syncIndustries(db, { fetchText }, { rps: 20 });

    // 基金没有公司概况，既不请求也不写状态
    expect(fetchText).not.toHaveBeenCalled();
    expect(stateOf('510300')).toBeNull();
    expect(getIndustrySyncSnapshot(db).coverage.total).toBe(0);
  });

  it('单只失败不阻塞后续标的', async () => {
    seed(['600519', '000001']);
    const fetchText = vi.fn(async (request: { url: string }) => {
      if (request.url.includes('600519')) {
        throw new Error('网络错误');
      }
      return JSON.stringify({ jbzl: [{ EM2016: '银行-银行-银行' }] });
    });

    await syncIndustries(db, { fetchText }, { rps: 20 });

    expect(stateOf('600519')?.status).toBe('failed');
    expect(industryOf('000001')).toBe('银行-银行-银行');
  });

  it('覆盖率统计成功/跳过/缺失', async () => {
    seed(['600519', '600001']);
    await syncIndustries(
      db,
      { fetchText: respond({ '600519': '食品饮料-饮料-白酒', '600001': '' }) },
      { rps: 20 }
    );

    const snapshot = getIndustrySyncSnapshot(db);
    expect(snapshot.coverage.total).toBe(2);
    expect(snapshot.coverage.success).toBe(1);
    expect(snapshot.coverage.skipped).toBe(1);
    expect(snapshot.coverage.missing).toBe(1);
  });

  it('同步进行中重复触发被拒绝', async () => {
    seed(['600519']);
    const slow = vi.fn(
      () =>
        new Promise<string>(resolve => {
          setTimeout(
            () => resolve(JSON.stringify({ jbzl: [{ EM2016: '食品饮料-饮料-白酒' }] })),
            30
          );
        })
    );

    const running = syncIndustries(db, { fetchText: slow }, { rps: 20 });
    await expect(syncIndustries(db, { fetchText: slow }, { rps: 20 })).rejects.toThrow('已在进行中');
    await running;
  });

  it('取消后保留已完成部分', async () => {
    seed(['600001', '600002', '600003', '600004', '600005']);
    const slow = vi.fn(
      () =>
        new Promise<string>(resolve => {
          setTimeout(() => resolve(JSON.stringify({ jbzl: [{ EM2016: '电子-半导体-半导体' }] })), 80);
        })
    );

    const running = syncIndustries(db, { fetchText: slow }, { rps: 20 });
    setTimeout(() => cancelIndustrySync(), 60);
    await running;

    const snapshot = getIndustrySyncSnapshot(db);
    expect(snapshot.running).toBe(false);
    expect(snapshot.coverage.success).toBeGreaterThan(0);
    expect(snapshot.coverage.success).toBeLessThan(5);
  });

  it('仅重试失败标的，成功与跳过都不重复请求', async () => {
    seed(['600519', '600002', '000001']);

    let bankAttempts = 0;
    const firstRun = vi.fn(async (request: { url: string }) => {
      if (request.url.includes('600519')) {
        return JSON.stringify({ jbzl: [{ EM2016: '食品饮料-饮料-白酒' }] });
      }
      if (request.url.includes('600002')) {
        return JSON.stringify({ jbzl: [{ EM2016: '' }] });
      }
      // 000001：首轮 1 次请求 + 3 次重试全部失败
      bankAttempts += 1;
      if (bankAttempts <= 4) {
        throw new Error('网络错误');
      }
      return JSON.stringify({ jbzl: [{ EM2016: '银行-银行-银行' }] });
    });

    await syncIndustries(db, { fetchText: firstRun }, { rps: 20 });
    expect(stateOf('000001')?.status).toBe('failed');
    expect(stateOf('600002')?.status).toBe('skipped');

    const retryOnly = vi.fn(async () =>
      JSON.stringify({ jbzl: [{ EM2016: '银行-银行-银行' }] })
    );
    await syncIndustries(db, { fetchText: retryOnly }, { rps: 20, forceRetryFailed: true });

    expect(retryOnly).toHaveBeenCalledTimes(1);
    expect(industryOf('000001')).toBe('银行-银行-银行');
    expect(stateOf('000001')?.status).toBe('success');
    expect(stateOf('600002')?.status).toBe('skipped');
    expect(industryOf('600002')).toBeNull();
  });

  it('结构异常记为失败而不是跳过', async () => {
    seed(['600519']);
    const fetchText = vi.fn(async () => JSON.stringify({ jbzl: [] }));
    await syncIndustries(db, { fetchText }, { rps: 20 });

    expect(stateOf('600519')?.status).toBe('failed');
  });
});

describe('连续失败熔断', () => {
  const buildCodes = (count: number, prefix: string): string[] =>
    Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(2, '0')}`);

  it(
    '连续失败达到阈值后中止，剩余标的保持待处理',
    async () => {
      const codes = buildCodes(20, '6003');
      seed(codes);
      const fetchText = vi.fn(async () => {
        throw new Error('网络错误');
      });

      await syncIndustries(db, { fetchText }, { rps: 20, concurrency: 1 });

      const snapshot = getIndustrySyncSnapshot(db);
      expect(snapshot.abortedReason).toContain('疑似被数据源限流');
      expect(snapshot.running).toBe(false);
      // 熔断发生在第 15 只，后 5 只不应被请求
      expect(snapshot.coverage.failed).toBe(15);
      expect(stateOf(codes[15])).toBeNull();
    },
    20_000
  );

  it(
    '成功响应会重置连续失败计数，不会误熔断',
    async () => {
    const codes = buildCodes(21, '6004');
    seed(codes);
    const failing = new Set(codes.slice(0, 10));
    const fetchText = vi.fn(async (request: { url: string }) => {
      const code = /code=[a-z]{2}(\d+)/.exec(request.url)?.[1] ?? '';
      if (failing.has(code)) {
        throw new Error('网络错误');
      }
      return JSON.stringify({ jbzl: [{ EM2016: '测试行业-测试二级-测试三级' }] });
    });

    await syncIndustries(db, { fetchText }, { rps: 20, concurrency: 1 });

    const snapshot = getIndustrySyncSnapshot(db);
    expect(snapshot.abortedReason).toBeNull();
      expect(snapshot.coverage.success).toBe(11);
      expect(snapshot.coverage.failed).toBe(10);
    },
    20_000
  );

  it(
    'skipped 也会重置连续失败计数',
    async () => {
    const codes = buildCodes(15, '6005');
    seed(codes);
    // 前 10 只失败，第 11 只明确无行业（skipped），后 4 只再失败 —— 连续失败最长 10，不应熔断
    const fetchText = vi.fn(async (request: { url: string }) => {
      const code = /code=[a-z]{2}(\d+)/.exec(request.url)?.[1] ?? '';
      if (code === codes[10]) {
        return JSON.stringify({ jbzl: [{ EM2016: '' }] });
      }
      throw new Error('网络错误');
    });

    await syncIndustries(db, { fetchText }, { rps: 20, concurrency: 1 });

    const snapshot = getIndustrySyncSnapshot(db);
      expect(snapshot.abortedReason).toBeNull();
      expect(snapshot.coverage.skipped).toBe(1);
      expect(snapshot.coverage.failed).toBe(14);
    },
    20_000
  );

  it(
    '熔断后再次触发可从剩余标的继续',
    async () => {
    const codes = buildCodes(20, '6006');
    seed(codes);
    const failAll = vi.fn(async () => {
      throw new Error('网络错误');
    });

      await syncIndustries(db, { fetchText: failAll }, { rps: 20, concurrency: 1 });
      expect(getIndustrySyncSnapshot(db).coverage.failed).toBe(15);

      await syncIndustries(db, { fetchText: failAll }, { rps: 20, concurrency: 1 });
      expect(getIndustrySyncSnapshot(db).coverage.failed).toBe(20);
    },
    30_000
  );
});
