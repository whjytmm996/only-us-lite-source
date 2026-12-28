-- 1.8.10 在线片源搜索持久缓存（10 分钟 TTL）
-- 1.8.9 用 Cache API 存搜索结果时，49 个采集站抓取已经贴到 Workers 免费版 50 子请求上限，
-- cache.put 会以 "Too many subrequests" 失败，导致搜索缓存从未真正命中。
-- 改用现有 D1（ROOM_DB）：D1 绑定不占 fetch 子请求额度，且跨 isolate 生效。
-- 只存搜索结果 JSON 与过期时间，不存 IP/用户身份/令牌。

CREATE TABLE IF NOT EXISTS cms_search_cache (
  cache_key  TEXT PRIMARY KEY,
  body       TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cms_search_cache_expires ON cms_search_cache(expires_at);
