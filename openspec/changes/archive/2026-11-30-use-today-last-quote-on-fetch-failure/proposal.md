## Why

交易时段内实时行情请求失败时，当前实现直接回退到业务库最新日 K 的收盘价（多数情况下是昨收）。若当日行情已经运行一段时间，展示价格会相对当日已获取到的行情明显倒退，误导用户判断。当日此前已成功取得实时价时，应优先复用该价格而不是昨收。

## What Changes

- 主进程新增按股票代码缓存「当日最后一次成功获取的实时价整行」的内存缓存，仅在实时行情成功且现价有效时更新，回退价不得写入缓存。
- 失败回退顺序改为：当日实时价缓存 → 业务库最新日 K → 不下发；只有当日尚无成功实时价时，才使用日 K 补齐。
- 缓存条目带本地日期，跨天自动失效，避免把昨日的实时价当作当日数据使用。
- 明确限制：缓存仅存于内存，应用盘中重启后缓存丢失，首次失败时退化为日 K 回退；该行为可接受，不在本变更中做持久化。
- 指数按同样规则处理：上次成功的指数数据仅在「当日」可复用；跨天不再复用旧值，全部失败时显示占位符并保留错误状态标签。
- 更新相关规格与单元测试，覆盖当日缓存优先、跨天失效、回退价不污染缓存三类场景。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `kline-price-fallback`: 回退结果的下发语义增加「当日成功实时价优先于日 K」及跨天缓存失效要求。
- `quote-data-source`: 失败不降级链路增加当日实时价缓存的更新与复用规则。
- `index-status-bar`: 指数失败时复用上次成功数据增加当日日期限制。

## Impact

- `electron/services/priceFetcher.ts`：新增当日实时价缓存及日期校验，调整 `mergeQuoteUpdates` 的回退优先级与指数错误降级逻辑。
- `tests/unit/priceFallback.test.ts`：补充缓存优先、跨天失效、回退价不写缓存等用例。
- `openspec/specs/kline-price-fallback/spec.md`、`openspec/specs/quote-data-source/spec.md`、`openspec/specs/index-status-bar/spec.md`：同步主规格。
- 不新增依赖；不改动 IPC 协议、前端展示组件、持仓页取价逻辑与数据源配置。
