-- 1.9.10 首页已核对评分池（TMDB / 豆瓣真实评分，只存公开影视元数据与真实评分）
-- 采集站最新列表换池频繁，高分推荐靠此表保留已核对高分片，不随候选池漂移消失。
-- 写入时只接受 voteAverage > 0 的 TMDB / 豆瓣结果，采集站评分永不写入；180 天无更新自动清理。

CREATE TABLE IF NOT EXISTS cms_rating_pool (
  pool_key   TEXT PRIMARY KEY,
  rating     REAL NOT NULL,
  data       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cms_rating_pool_rating ON cms_rating_pool(rating DESC, updated_at DESC);
