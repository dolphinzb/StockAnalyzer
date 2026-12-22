-- 放宽自选股买入/卖出阈值的必填约束：允许两项同时为空（未设置监控阈值）
CREATE TABLE watchlist_stocks_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stock_code TEXT UNIQUE NOT NULL,
  stock_name TEXT NOT NULL,
  buy_threshold REAL,
  sell_threshold REAL,
  monitor_enabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

INSERT INTO watchlist_stocks_new (
  id,
  stock_code,
  stock_name,
  buy_threshold,
  sell_threshold,
  monitor_enabled,
  created_at,
  updated_at,
  sort_order
)
SELECT
  id,
  stock_code,
  stock_name,
  buy_threshold,
  sell_threshold,
  monitor_enabled,
  created_at,
  updated_at,
  sort_order
FROM watchlist_stocks;

DROP TABLE watchlist_stocks;
ALTER TABLE watchlist_stocks_new RENAME TO watchlist_stocks;

CREATE INDEX IF NOT EXISTS idx_watchlist_stocks_monitor_enabled
ON watchlist_stocks(monitor_enabled);

CREATE INDEX IF NOT EXISTS idx_watchlist_stocks_stock_code
ON watchlist_stocks(stock_code);
