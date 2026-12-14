-- ============================================================
-- V4：删除 sync_state 任务调度体系
--
-- 日线补录改为 K 线指定区间直连更新，不再维护全量回填/增量补跑任务。
-- 行情事实表、因子表、停牌事件与行业同步状态表均不受影响。
-- 迁移文件内不得出现 BEGIN / COMMIT（执行器统一包事务）。
-- ============================================================

DROP INDEX IF EXISTS idx_sync_state_due;
DROP INDEX IF EXISTS idx_sync_state_stock;
DROP TABLE IF EXISTS sync_state;

DELETE FROM meta WHERE key IN (
  'sync_control_state',
  'sync_mode',
  'sync_started_at',
  'last_full_backfill_at',
  'last_incremental_at',
  'last_universe_refresh_at',
  'backfill_start_date',
  'sync_concurrency',
  'sync_rps'
);
