-- 首页已核对评分池（TMDB / 豆瓣真实评分，只存公开影视元数据与真实评分）
-- 采集站最新列表换池频繁，高分推荐靠此表保留已核对高分片，不随候选池漂移消失。
-- 写入只接受 voteAverage >= 7.0 且有海报的 TMDB / 豆瓣结果；采集站评分永不写入。
-- 只增不减：过期条目不删除，读取时降权（新鲜条目优先），由定时任务按批复核刷新。

CREATE TABLE IF NOT EXISTS cms_rating_pool (
  pool_key   TEXT PRIMARY KEY,
  rating     REAL NOT NULL,
  data       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cms_rating_pool_rating ON cms_rating_pool(rating DESC, updated_at DESC);

-- 最近一次核对记录：用于避免失败条目每轮重复占用复核批次
CREATE TABLE IF NOT EXISTS cms_rating_pool_checks (
  pool_key   TEXT PRIMARY KEY,
  checked_at INTEGER NOT NULL,
  status     TEXT NOT NULL,
  rating     REAL
);

-- 刷新任务元信息：last_refresh 存当前行数/达标数/过期数/最近刷新时间等统计
CREATE TABLE IF NOT EXISTS cms_rating_pool_meta (
  meta_key   TEXT PRIMARY KEY,
  meta_value TEXT NOT NULL
);
