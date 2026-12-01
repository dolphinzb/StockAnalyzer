-- ============================================================
-- V2：停复牌事件
--
-- 只依赖 V1 的 securities / trading_calendar / sync_state，不改变既有表。
-- 约定与 V1 一致：日期列为 TEXT YYYY-MM-DD，时间戳列为 INTEGER epoch 秒。
-- 迁移文件内不得出现 BEGIN / COMMIT（执行器统一包事务）。
-- ============================================================

CREATE TABLE IF NOT EXISTS suspension_events (
  stock_code TEXT NOT NULL,
  suspend_date TEXT NOT NULL,
  expected_resume_date TEXT,
  actual_resume_date TEXT,
  reason TEXT,
  source TEXT NOT NULL,
  source_updated_at INTEGER,
  fetched_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (stock_code, suspend_date),
  CHECK (actual_resume_date IS NULL OR actual_resume_date >= suspend_date)
) WITHOUT ROWID;

-- 覆盖判定需要按股票查找仍未关闭/已关闭的区间
CREATE INDEX IF NOT EXISTS idx_suspension_events_open
  ON suspension_events (stock_code, actual_resume_date);

-- 刷新截至日期/页面清单需要按停牌起始日排序
CREATE INDEX IF NOT EXISTS idx_suspension_events_code_date
  ON suspension_events (stock_code, suspend_date);
