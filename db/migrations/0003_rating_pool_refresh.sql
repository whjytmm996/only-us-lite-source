-- 1.9.12 评分池定时刷新：只增不减前提下的复核记录与刷新统计表（不动既有行）
CREATE TABLE IF NOT EXISTS cms_rating_pool_checks (
  pool_key   TEXT PRIMARY KEY,
  checked_at INTEGER NOT NULL,
  status     TEXT NOT NULL,
  rating     REAL
);

CREATE TABLE IF NOT EXISTS cms_rating_pool_meta (
  meta_key   TEXT PRIMARY KEY,
  meta_value TEXT NOT NULL
);
