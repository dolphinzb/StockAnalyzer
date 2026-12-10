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
  getMarketMeta,
  openMarketDatabase,
  queryMarketRows,
  type MarketDatabase,
} from '../../electron/marketDatabase';
import {
  enrichMissingNames,
  fetchBseSecurities,
  fetchEastmoneyListingDate,
  fetchSseFundSecurities,
  fetchSseSecurities,
  fetchSzseFundSecurities,
  fetchSzseSecurities,
  inferExchange,
  inferSecurityExchange,
  isAShareCode,
  isSupportedSecurityCode,
  normalizeDate,
  parseBseRows,
  parseSdkCodes,
  parseSseFundRows,
  parseSseRows,
  parseSzseFundRows,
  parseSzseRows,
  stripHtml,
  syncSecuritiesUniverse,
  syncTradingCalendar,
  type MarketHttpFetch,
  type ParsedSecurity,
  type UniverseDeps,
} from '../../electron/services/marketUniverseService';
import {
  getSecurity,
  listTradingCalendar,
  mergeSecurityBatches,
  saveSecurities,
  searchSecurities,
  type MarketSecurityBatch,
  type MarketSecurityRow,
} from '../../electron/services/marketRepository';
import { latestTradingDay, nextTradingDay } from '../../electron/services/marketSyncPolicy';
import type { SecuritiesRefreshStepUpdate } from '../../shared/types';

let db: MarketDatabase;

beforeEach(() => {
  db = openMarketDatabase(':memory:', true);
});

afterEach(() => {
  db.close();
});

describe('代码识别与 B 股排除', () => {
  it('沪深北 A 股代码映射到正确交易所', () => {
    expect(inferExchange('600519')).toBe('SH');
    expect(inferExchange('688981')).toBe('SH');
    expect(inferExchange('000001')).toBe('SZ');
    expect(inferExchange('002594')).toBe('SZ');
    expect(inferExchange('300750')).toBe('SZ');
    expect(inferExchange('920000')).toBe('BJ');
    expect(inferExchange('430047')).toBe('BJ');
    expect(inferExchange('873169')).toBe('BJ');
  });

  it('B 股、基金与非法代码被排除', () => {
    expect(inferExchange('900901')).toBeNull();
    expect(inferExchange('200011')).toBeNull();
    expect(isAShareCode('510050')).toBe(false);
    expect(isAShareCode('159915')).toBe(false);
    expect(isAShareCode('60051')).toBe(false);
  });
});

describe('场内基金代码识别', () => {
  it('基金代码按号段映射交易所，且不属于 A 股', () => {
    expect(inferSecurityExchange('588000')).toBe('SH');
    expect(inferSecurityExchange('510050')).toBe('SH');
    expect(inferSecurityExchange('501050')).toBe('SH');
    expect(inferSecurityExchange('530000')).toBe('SH');
    expect(inferSecurityExchange('551000')).toBe('SH');
    expect(inferSecurityExchange('159915')).toBe('SZ');
    expect(inferSecurityExchange('160105')).toBe('SZ');
    expect(inferSecurityExchange('180101')).toBe('SZ');

    // A 股语义保持不变
    expect(inferExchange('588000')).toBeNull();
    expect(isAShareCode('588000')).toBe(false);
    expect(isSupportedSecurityCode('588000')).toBe(true);
    expect(isSupportedSecurityCode('600519')).toBe(true);
  });

  it('B 股、可转债与非法代码仍被排除', () => {
    expect(inferSecurityExchange('900901')).toBeNull();
    expect(inferSecurityExchange('200011')).toBeNull();
    expect(inferSecurityExchange('113001')).toBeNull();
    expect(inferSecurityExchange('58800')).toBeNull();
    expect(inferSecurityExchange('000001.SZ')).toBeNull();
    expect(isSupportedSecurityCode('900901')).toBe(false);
  });

  it('SDK 代码列表中的基金以 sdk_active 入池', () => {
    const rows = parseSdkCodes(['sh588000', 'sz159915', '600519', '900901']);
    expect(rows.map(row => row.code)).toEqual(['588000', '159915', '600519']);
    expect(rows.map(row => row.exchange)).toEqual(['SH', 'SZ', 'SH']);
    expect(rows.every(row => row.codeSource === 'sdk_active')).toBe(true);
  });
});

describe('基金名录字段映射', () => {
  it('上交所：fundCode / fundAbbr / listingDate，来源复用 sse_name', () => {
    const rows = parseSseFundRows([
      {
        fundCode: '588000',
        fundAbbr: '科创50',
        listingDate: '20201116',
        secNameFull: '科创50ETF华夏',
      },
      // 新增 53/55 号段同样入池
      { fundCode: '530000', fundAbbr: '上证180E', listingDate: '20250106' },
      { fundCode: '551000', fundAbbr: '公司债', listingDate: '20220310' },
      // 非基金代码（股票名录混入）被过滤
      { fundCode: '600519', fundAbbr: '贵州茅台', listingDate: '20010827' },
    ]);

    expect(rows.map(row => row.code)).toEqual(['588000', '530000', '551000']);
    expect(rows[0]).toEqual({
      code: '588000',
      exchange: 'SH',
      name: '科创50',
      listDate: '2020-11-16',
      delistDate: null,
      isActive: true,
      codeSource: 'sse_name',
    });
    expect(rows[1]).toMatchObject({ code: '530000', exchange: 'SH', name: '上证180E' });
    expect(rows[2]).toMatchObject({ code: '551000', exchange: 'SH', name: '公司债' });
  });

  it('深交所：剥离 HTML 的 sys_key / jjywjc，日期取 ssrq', () => {
    const rows = parseSzseFundRows([
      {
        sys_key:
          "<a href='http://www.szse.cn/lookup?code=159915' target='_blank'><u>159915</u></a>",
        jjywjc: "<a href='javascript:void(0);'>创业板ETF</a>",
        ssrq: '2011-09-20',
      },
      { sys_key: '158000', jjywjc: '港股金融', ssrq: '2026-08-26' },
      { sys_key: '000001', jjywjc: '平安银行', ssrq: '1991-04-03' },
    ]);

    expect(rows.map(row => row.code)).toEqual(['159915', '158000']);
    expect(rows[0]).toMatchObject({
      code: '159915',
      exchange: 'SZ',
      name: '创业板ETF',
      listDate: '2011-09-20',
      isActive: true,
      codeSource: 'szse_name',
    });
  });
});

describe('交易所名录字段映射', () => {
  it('上交所：A_STOCK_CODE / COMPANY_ABBR / LIST_DATE', () => {
    const rows = parseSseRows(
      [{ A_STOCK_CODE: '600519', COMPANY_ABBR: '贵州茅台', LIST_DATE: '2001-08-27' }],
      false
    );
    expect(rows).toEqual([
      {
        code: '600519',
        exchange: 'SH',
        name: '贵州茅台',
        listDate: '2001-08-27',
        delistDate: null,
        isActive: true,
        codeSource: 'sse_name',
      },
    ]);
  });

  it('深交所：agdm / agjc（剥离 HTML）/ agssrq', () => {
    const rows = parseSzseRows(
      [
        {
          agdm: '000001',
          agjc: '<a href="/x">平安银行</a>',
          agssrq: '1991-04-03',
        },
      ],
      false
    );
    expect(rows[0].code).toBe('000001');
    expect(rows[0].exchange).toBe('SZ');
    expect(rows[0].name).toBe('平安银行');
    expect(rows[0].listDate).toBe('1991-04-03');
    expect(rows[0].codeSource).toBe('szse_name');
  });

  it('深交所退市：zqdm / zqjc / ssrq / zzrq', () => {
    const rows = parseSzseRows(
      [{ zqdm: '000003', zqjc: 'PT金田A', ssrq: '1991-07-03', zzrq: '2002-06-14' }],
      true
    );
    expect(rows[0].isActive).toBe(false);
    expect(rows[0].delistDate).toBe('2002-06-14');
    expect(rows[0].codeSource).toBe('szse_delist');
  });

  it('北交所：中文键名映射', () => {
    const rows = parseBseRows(
      [{ 证券代码: '920000', 证券简称: '安徽凤凰', 上市日期: '2020-07-27' }],
      false
    );
    expect(rows[0].exchange).toBe('BJ');
    expect(rows[0].name).toBe('安徽凤凰');
    expect(rows[0].listDate).toBe('2020-07-27');
    expect(rows[0].codeSource).toBe('bse_name');
  });

  it('HTML 剥离与空白压缩', () => {
    expect(stripHtml('<a href="#">  贵州 &nbsp;茅台 </a>')).toBe('贵州 茅台');
  });

  it('日期归一化兼容带时间的东财 F10 值', () => {
    expect(normalizeDate('2020-12-23 00:00:00')).toBe('2020-12-23');
    expect(normalizeDate('20201223')).toBe('2020-12-23');
  });

  it('SDK 代码列表识别带前缀与纯数字', () => {
    const rows = parseSdkCodes(['sh600519', 'sz000001', 'bj920000', '900901']);
    expect(rows.map(row => row.code)).toEqual(['600519', '000001', '920000']);
    expect(rows.every(row => row.codeSource === 'sdk_active')).toBe(true);
  });
});

describe('SDK 名称兜底代码格式', () => {
  it('按交易所传带市场前缀代码，并把响应映射回内部纯代码', async () => {
    const requested: string[][] = [];
    const deps: UniverseDeps = {
      fetchText: async () => '',
      sdk: {
        getHistoryKline: async () => [],
        getAShareCodeList: async () => [],
        getTradingCalendar: async () => [],
        getAllQuotesByCodes: async codes => {
          requested.push(codes);
          const names: Record<string, string> = {
            bj430047: '北交所测试',
            sh600519: '贵州茅台',
            sz000001: '平安银行',
          };
          return codes.map(code => ({ code, name: names[code] ?? code }));
        },
      },
    };
    const items: ParsedSecurity[] = [
      { code: '430047', exchange: 'BJ', name: '430047', listDate: null, delistDate: null, isActive: true, codeSource: 'sdk_active' },
      { code: '600519', exchange: 'SH', name: '600519', listDate: null, delistDate: null, isActive: true, codeSource: 'sdk_active' },
      { code: '000001', exchange: 'SZ', name: '000001', listDate: null, delistDate: null, isActive: true, codeSource: 'sdk_active' },
    ];

    await enrichMissingNames(deps, items);

    expect(requested).toEqual([['bj430047', 'sh600519', 'sz000001']]);
    expect(items.map(item => item.name)).toEqual(['北交所测试', '贵州茅台', '平安银行']);
    expect(items.map(item => item.code)).toEqual(['430047', '600519', '000001']);
    expect(items[0].listDate).toBeNull();
  });
});

describe('交易所名录抓取', () => {
  function makeDeps(fetchText: MarketHttpFetch): UniverseDeps {
    return {
      fetchText,
      sdk: {
        getHistoryKline: async () => [],
        getAShareCodeList: async () => [],
        getTradingCalendar: async () => [],
      },
    };
  }

  it('上交所名录在市状态为 2', async () => {
    const urls: string[] = [];
    const rows = await fetchSseSecurities(
      makeDeps(async request => {
        urls.push(request.url);
        const stockType = new URL(request.url).searchParams.get('STOCK_TYPE');
        return JSON.stringify({
          result: [
            {
              A_STOCK_CODE: stockType === '1' ? '600519' : '688001',
              COMPANY_ABBR: stockType === '1' ? '贵州茅台' : '华兴源创',
              LIST_DATE: '20010827',
            },
          ],
          pageHelp: { pageCount: 0, total: 0 },
        });
      }),
      false
    );

    expect(urls).toHaveLength(2);
    for (const url of urls) {
      expect(new URL(url).searchParams.get('COMPANY_STATUS')).toBe('2');
    }
    expect(rows.map(row => row.code)).toEqual(['600519', '688001']);
    expect(rows[0].name).toBe('贵州茅台');
  });

  it('深交所在市名录读取 1110 的 A 股列表块', async () => {
    const urls: string[] = [];
    const rows = await fetchSzseSecurities(
      makeDeps(async request => {
        urls.push(request.url);
        return JSON.stringify([
          {
            metadata: { tabkey: 'tab1', pagecount: 1 },
            data: [{ agdm: '000001', agjc: '<a href="#">平安银行</a>', agssrq: '19910403' }],
          },
          { metadata: { tabkey: 'tab2', pagecount: 1 }, data: [] },
        ]);
      }),
      false
    );

    expect(new URL(urls[0]).searchParams.get('CATALOGID')).toBe('1110');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      code: '000001',
      name: '平安银行',
      isActive: true,
      codeSource: 'szse_name',
    });
  });

  it('深交所退市清单读取 1793_ssgs 的终止上市块', async () => {
    const urls: string[] = [];
    const rows = await fetchSzseSecurities(
      makeDeps(async request => {
        urls.push(request.url);
        return JSON.stringify([
          { metadata: { tabkey: 'tab1', pagecount: 1 }, data: [] },
          {
            metadata: { tabkey: 'tab2', pagecount: 1 },
            data: [{ zqdm: '000003', zqjc: 'PT金田A', ssrq: '19910703', zzrq: '20020614' }],
          },
        ]);
      }),
      true
    );

    expect(new URL(urls[0]).searchParams.get('CATALOGID')).toBe('1793_ssgs');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      code: '000003',
      name: 'PT金田A',
      isActive: false,
      delistDate: '2002-06-14',
      codeSource: 'szse_delist',
    });
  });

  it('北交所名录读取 JSONP 分页块与 xxgprq 日期字段', async () => {
    const rows = await fetchBseSecurities(
      makeDeps(async () => {
        const payload = [{ content: [{ xxzqdm: '920000', xxzqjc: '安徽凤凰', xxgprq: '20201223' }], totalPages: 1 }];
        return `null(${JSON.stringify(payload)})`;
      }),
      false
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      code: '920000',
      exchange: 'BJ',
      name: '安徽凤凰',
      listDate: '2020-12-23',
      codeSource: 'bse_name',
    });
  });

  it('东财 F10 兜底按市场前缀请求并从 fxxg 读取上市日期', async () => {
    const urls: string[] = [];
    const date = await fetchEastmoneyListingDate(
      makeDeps(async request => {
        urls.push(request.url);
        return JSON.stringify({ fxxg: [{ LISTING_DATE: '2020-12-23 00:00:00' }] });
      }),
      '920000',
      'BJ'
    );

    expect(new URL(urls[0]).searchParams.get('code')).toBe('bj920000');
    expect(date).toBe('2020-12-23');
  });
});

describe('基金名录抓取', () => {
  function makeDeps(fetchText: MarketHttpFetch): UniverseDeps {
    return {
      fetchText,
      sdk: {
        getHistoryKline: async () => [],
        getAShareCodeList: async () => [],
        getTradingCalendar: async () => [],
      },
    };
  }

  /** 上交所基金名录响应：按 subClass 决定返回行 */
  function sseFundPayload(rows: Array<Record<string, unknown>>, pageCount = 1): string {
    return JSON.stringify({ result: [], pageHelp: { data: rows, pageCount, total: rows.length } });
  }

  it('上交所基金名录遍历全部分类并带 Referer', async () => {
    const requests: Array<{ fundType: string | null; subClass: string | null; referer?: string }> = [];
    const rows = await fetchSseFundSecurities(
      makeDeps(async request => {
        const params = new URL(request.url).searchParams;
        const subClass = params.get('subClass');
        requests.push({
          fundType: params.get('fundType'),
          subClass,
          referer: request.headers?.Referer,
        });
        if (params.get('sqlId') !== 'FUND_LIST') {
          return sseFundPayload([]);
        }
        if (subClass === '01') {
          return sseFundPayload([
            { fundCode: '510050', fundAbbr: '50ETF', listingDate: '20050223' },
          ]);
        }
        if (subClass === '09') {
          return sseFundPayload([
            { fundCode: '588000', fundAbbr: '科创50', listingDate: '20201116' },
          ]);
        }
        return sseFundPayload([]);
      })
    );

    expect(rows.map(row => row.code)).toEqual(['510050', '588000']);
    expect(rows.every(row => row.exchange === 'SH')).toBe(true);
    expect(rows.every(row => row.codeSource === 'sse_name')).toBe(true);
    expect(requests).toHaveLength(7);
    expect(requests.every(item => item.fundType === '00')).toBe(true);
    expect(requests.map(item => item.subClass)).toEqual([
      '01',
      '02',
      '03',
      '05',
      '06',
      '08',
      '09',
    ]);
    expect(requests.every(item => item.referer === 'https://www.sse.com.cn/')).toBe(true);
  });

  it('上交所基金名录按 pageCount 继续翻页', async () => {
    const pagesBySubClass = new Map<string, number[]>();
    const rows = await fetchSseFundSecurities(
      makeDeps(async request => {
        const params = new URL(request.url).searchParams;
        const subClass = params.get('subClass') ?? '';
        const pageNo = Number(params.get('pageHelp.pageNo'));
        pagesBySubClass.set(subClass, [...(pagesBySubClass.get(subClass) ?? []), pageNo]);
        if (subClass !== '01') {
          return sseFundPayload([]);
        }
        return pageNo === 1
          ? sseFundPayload([{ fundCode: '510050', fundAbbr: '50ETF', listingDate: '20050223' }], 2)
          : sseFundPayload([{ fundCode: '510300', fundAbbr: '300ETF', listingDate: '20120528' }], 2);
      })
    );

    expect(pagesBySubClass.get('01')).toEqual([1, 2]);
    expect(rows.map(row => row.code)).toEqual(['510050', '510300']);
  });

  it('上交所单个分类异常不影响其它分类', async () => {
    const rows = await fetchSseFundSecurities(
      makeDeps(async request => {
        const subClass = new URL(request.url).searchParams.get('subClass');
        if (subClass === '03') {
          throw new Error('模拟分类接口不可用');
        }
        if (subClass === '09') {
          return sseFundPayload([
            { fundCode: '588000', fundAbbr: '科创50', listingDate: '20201116' },
          ]);
        }
        return sseFundPayload([]);
      })
    );

    expect(rows.map(row => row.code)).toEqual(['588000']);
  });

  it('深交所基金名录按 1956 分页读取并剥离 HTML', async () => {
    const urls: string[] = [];
    const rows = await fetchSzseFundSecurities(
      makeDeps(async request => {
        urls.push(request.url);
        const pageNo = Number(new URL(request.url).searchParams.get('PAGENO'));
        const data =
          pageNo === 1
            ? [
                {
                  sys_key: "<a href='#'><u>159915</u></a>",
                  jjywjc: "<a href='#'>创业板ETF</a>",
                  ssrq: '2011-09-20',
                },
              ]
            : [{ sys_key: '158000', jjywjc: '港股金融', ssrq: '2026-08-26' }];
        return JSON.stringify([{ metadata: { tabkey: 'tab1', pagecount: 2 }, data }]);
      })
    );

    expect(urls).toHaveLength(2);
    for (const url of urls) {
      expect(new URL(url).searchParams.get('CATALOGID')).toBe('1956');
      expect(new URL(url).searchParams.get('TABKEY')).toBe('tab1');
    }
    expect(rows.map(row => row.code)).toEqual(['159915', '158000']);
    expect(rows[0]).toMatchObject({
      name: '创业板ETF',
      listDate: '2011-09-20',
      exchange: 'SZ',
      codeSource: 'szse_name',
    });
  });

  it('退市范围同步不拉取基金名录', async () => {
    const urls: string[] = [];
    const deps: UniverseDeps = {
      fetchText: async request => {
        urls.push(request.url);
        return '[]';
      },
      sdk: {
        getHistoryKline: async () => [],
        getAShareCodeList: async () => [],
        getTradingCalendar: async () => [],
      },
    };

    await syncSecuritiesUniverse(db, deps, 'delisted');

    expect(urls.some(url => url.includes('FUND_LIST'))).toBe(false);
    expect(urls.some(url => url.includes('CATALOGID=1956'))).toBe(false);
  });

  it('在市范围同步把基金按 sse_name 写入证券池并标记 FUND', async () => {
    const deps: UniverseDeps = {
      fetchText: async request => {
        const params = new URL(request.url).searchParams;
        if (params.get('sqlId') === 'FUND_LIST' && params.get('subClass') === '09') {
          return sseFundPayload([
            { fundCode: '588000', fundAbbr: '科创50', listingDate: '20201116' },
          ]);
        }
        return '[]';
      },
      sdk: {
        getHistoryKline: async () => [],
        getAShareCodeList: async () => [],
        getTradingCalendar: async () => [],
      },
    };

    await syncSecuritiesUniverse(db, deps, 'active');

    expect(getSecurity(db, '588000')).toMatchObject({
      exchange: 'SH',
      name: '科创50',
      type: 'FUND',
      listDate: '2020-11-16',
      codeSource: 'sse_name',
    });
  });
});

describe('证券池合并优先级', () => {
  const empty = new Map<string, MarketSecurityRow>();

  function batch(
    codeSource: MarketSecurityBatch['codeSource'],
    rows: MarketSecurityBatch['rows']
  ): MarketSecurityBatch {
    return { codeSource, rows };
  }

  it('manual > 退市清单 > 交易所名录 > sdk', () => {
    const merged = mergeSecurityBatches(
      empty,
      [
        batch('sdk_active', [
          { code: '600519', exchange: 'SH', name: '600519', listDate: null, delistDate: null, isActive: true },
        ]),
        batch('sse_name', [
          { code: '600519', exchange: 'SH', name: '贵州茅台', listDate: '2001-08-27', delistDate: null, isActive: true },
        ]),
        batch('manual', [
          { code: '600519', exchange: 'SH', name: '手工名称', listDate: null, delistDate: null, isActive: true },
        ]),
      ],
      100
    );

    expect(merged).toHaveLength(1);
    expect(merged[0].name).toBe('手工名称');
    // 低优先级来源不能清空已有日期
    expect(merged[0].listDate).toBe('2001-08-27');
    expect(merged[0].codeSource).toBe('manual');
  });

  it('退市来源不覆盖更高优先级的人工记录', () => {
    const existing = new Map<string, MarketSecurityRow>([
      [
        '600001',
        {
          code: '600001',
          exchange: 'SH',
          name: '邯郸钢铁',
          type: 'STOCK',
          listDate: '1998-01-22',
          delistDate: '2009-12-29',
          isActive: false,
          codeSource: 'manual',
        },
      ],
    ]);

    const merged = mergeSecurityBatches(
      existing,
      [
        batch('sse_delist', [
          { code: '600001', exchange: 'SH', name: '旧简称', listDate: null, delistDate: null, isActive: false },
        ]),
      ],
      200
    );

    expect(merged[0].name).toBe('邯郸钢铁');
    expect(merged[0].delistDate).toBe('2009-12-29');
  });

  it('在市名录与退市清单合并后同时存在', () => {
    const merged = mergeSecurityBatches(
      empty,
      [
        batch('sse_name', [
          { code: '600519', exchange: 'SH', name: '贵州茅台', listDate: '2001-08-27', delistDate: null, isActive: true },
        ]),
        batch('sse_delist', [
          { code: '600001', exchange: 'SH', name: '邯郸钢铁', listDate: null, delistDate: null, isActive: false },
        ]),
      ],
      300
    );

    expect(merged).toHaveLength(2);
    const delisted = merged.find(row => row.code === '600001');
    expect(delisted?.isActive).toBe(false);
    expect(delisted?.codeSource).toBe('sse_delist');
  });

  it('保存后按交易所与在市状态可查', () => {
    const merged = mergeSecurityBatches(
      empty,
      [
        batch('sse_name', [
          { code: '600519', exchange: 'SH', name: '贵州茅台', listDate: '2001-08-27', delistDate: null, isActive: true },
        ]),
      ],
      400
    );
    saveSecurities(db, merged, 400);

    const rows = queryMarketRows("SELECT code, is_active FROM securities WHERE exchange = 'SH'", [], db);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0][1])).toBe(1);
  });

  it('证券类型由代码推导：基金写 FUND、股票写 STOCK', () => {
    saveSecurities(
      db,
      [
        {
          code: '588000',
          exchange: 'SH',
          name: '科创50ETF华夏',
          listDate: '2020-11-16',
          delistDate: null,
          isActive: true,
          codeSource: 'sse_name',
          fetchedAt: 500,
        },
        {
          code: '600519',
          exchange: 'SH',
          name: '贵州茅台',
          listDate: '2001-08-27',
          delistDate: null,
          isActive: true,
          codeSource: 'sse_name',
          fetchedAt: 500,
        },
      ],
      500
    );

    expect(getSecurity(db, '588000')?.type).toBe('FUND');
    expect(getSecurity(db, '600519')?.type).toBe('STOCK');
  });

  it('重复同步不会把基金改写为 STOCK', () => {
    saveSecurities(
      db,
      [
        {
          code: '159915',
          exchange: 'SZ',
          name: '创业板ETF',
          listDate: '2011-09-20',
          delistDate: null,
          isActive: true,
          codeSource: 'szse_name',
          fetchedAt: 600,
        },
      ],
      600
    );
    expect(getSecurity(db, '159915')?.type).toBe('FUND');

    // 低优先级来源（sdk_active）再次同步同一只基金
    saveSecurities(
      db,
      [
        {
          code: '159915',
          exchange: 'SZ',
          name: '159915',
          listDate: null,
          delistDate: null,
          isActive: true,
          codeSource: 'sdk_active',
          fetchedAt: 700,
        },
      ],
      700
    );

    expect(getSecurity(db, '159915')?.type).toBe('FUND');
    expect(searchSecurities(db, { keyword: '159915' }).items[0].type).toBe('FUND');
  });
});

describe('证券池步骤进度', () => {
  it('按来源上报 running / done / failed，并在合并后上报总数', async () => {
    const updates: SecuritiesRefreshStepUpdate[] = [];
    const deps: UniverseDeps = {
      fetchText: async request => {
        if (request.url.includes('query.sse.com.cn')) {
          return JSON.stringify({ result: [], pageHelp: { total: 0, pageCount: 0 } });
        }
        if (request.url.includes('szse.cn')) {
          return JSON.stringify([]);
        }
        return JSON.stringify({ data: { content: [], page: { totalPages: 0 } } });
      },
      sdk: {
        getHistoryKline: async () => [],
        getAShareCodeList: async () => ['600519'],
        getTradingCalendar: async () => [],
      },
      onStep: update => updates.push(update),
    };

    await syncSecuritiesUniverse(db, deps, 'active');

    const byId = new Map(updates.map(update => [update.id, update]));
    expect(byId.get('sdk_codes')).toMatchObject({ status: 'done', count: 1 });
    expect(byId.get('sse_active')).toMatchObject({ status: 'failed' });
    expect(byId.get('merge')).toMatchObject({ status: 'done', count: 1 });
    expect(updates.some(update => update.status === 'running')).toBe(true);
    expect(byId.get('sdk_codes')?.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe('交易日历', () => {
  it('整表替换：新增日期出现、删除日期消失', async () => {
    const deps = {
      fetchText: async () => '',
      sdk: {
        getHistoryKline: async () => [],
        getAShareCodeList: async () => [],
        getTradingCalendar: async () => ['2026-11-20', '2026-11-23', '2026-11-24'],
      },
      now: () => 1000,
    };

    await syncTradingCalendar(db, deps);
    expect(listTradingCalendar(db)).toEqual(['2026-11-20', '2026-11-23', '2026-11-24']);
    expect(getMarketMeta('calendar_source', db)).toBe('sse_szse_bj_calendar');

    const second = {
      ...deps,
      sdk: {
        ...deps.sdk,
        getTradingCalendar: async () => ['2026-11-24', '2026-11-25'],
      },
    };
    await syncTradingCalendar(db, second);
    expect(listTradingCalendar(db)).toEqual(['2026-11-24', '2026-11-25']);
  });

  it('未来已公布交易日入库，但最新交易日只取不晚于今天', async () => {
    const deps = {
      fetchText: async () => '',
      sdk: {
        getHistoryKline: async () => [],
        getAShareCodeList: async () => [],
        getTradingCalendar: async () => ['2026-11-24', '2026-12-31'],
      },
      now: () => 1000,
    };
    await syncTradingCalendar(db, deps);

    const calendar = listTradingCalendar(db);
    expect(calendar).toContain('2026-12-31');
    expect(latestTradingDay(calendar, '2026-11-25')).toBe('2026-11-24');
    expect(nextTradingDay(calendar, '2026-11-24')).toBe('2026-12-31');
  });

  it('空日历拒绝整表替换，避免清空已有数据', async () => {
    await syncTradingCalendar(db, {
      fetchText: async () => '',
      sdk: {
        getHistoryKline: async () => [],
        getAShareCodeList: async () => [],
        getTradingCalendar: async () => ['2026-11-24'],
      },
    });

    await expect(
      syncTradingCalendar(db, {
        fetchText: async () => '',
        sdk: {
          getHistoryKline: async () => [],
          getAShareCodeList: async () => [],
          getTradingCalendar: async () => [],
        },
      })
    ).rejects.toThrow(/交易日历为空/);

    expect(listTradingCalendar(db)).toEqual(['2026-11-24']);
  });
});
