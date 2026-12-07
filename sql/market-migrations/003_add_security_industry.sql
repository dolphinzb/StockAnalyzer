-- ============================================================
-- V3：证券行业分类
--
-- 只依赖 V1 的 securities，不改变任何既有列的语义。
-- 新增三列全部可空：存量库升级后为 NULL，既有查询不受影响
-- （代码中已确认不存在 SELECT *，追加列不会造成按位置取值错位）。
--
-- industry 保存数据源返回的行业名称原文（东财为二级行业名，如「白酒Ⅱ」），
-- 不做分级拆分、不推断不存在的一级行业。
--
-- 约定与 V1 一致：时间戳列为 INTEGER epoch 秒。
-- 迁移文件内不得出现 BEGIN / COMMIT（执行器统一包事务）。
-- ============================================================

ALTER TABLE securities ADD COLUMN industry TEXT;
ALTER TABLE securities ADD COLUMN industry_source TEXT;
ALTER TABLE securities ADD COLUMN industry_synced_at INTEGER;

-- ============================================================
-- 行业同步状态（按标的记录成功 / 失败 / 跳过）
--
-- 为什么不复用 V1 的 sync_state：
--   sync_state.data_kind 是 CHECK 枚举，新增取值必须修改已发布的 001_init.sql，
--   与「已发布迁移不可修改」原则冲突；且 sync_state 的任务语义绑定的是
--   「行情日期区间任务」，与「单只证券的元数据」不同。
--
-- status 区分：
--   pending  待处理
--   running  处理中（进程异常退出后由启动逻辑重置为 pending）
--   success  已成功写入行业
--   failed   临时失败，可重试
--   skipped  接口确认查不到（退市股等），不重试
-- ============================================================

CREATE TABLE IF NOT EXISTS security_industry_sync_state (
  code TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'running', 'success', 'failed', 'skipped')
  ),
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
