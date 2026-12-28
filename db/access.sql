-- Only Us 访问控制：IP 黑名单（手动止损）+ 按 IP 限流计数（主动防滥用）
-- 复用 ROOM_DB。只存 IP 与计数，不存用户身份、不存影片内容。

CREATE TABLE IF NOT EXISTS ip_blocklist (
  ip         TEXT PRIMARY KEY,
  reason     TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL DEFAULT 0   -- 0 = 永久；否则到点自动解封
);

CREATE TABLE IF NOT EXISTS rate_limit (
  key        TEXT PRIMARY KEY,            -- ip|类别|固定窗口
  count      INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS rate_limit_expires ON rate_limit (expires_at);

-- 限流默认配置（白名单 key，见 functions/lib/admin.ts）。额度按两人正常用量放宽，HLS 分片多给足。
INSERT OR IGNORE INTO app_config (key, value, updated_at) VALUES
  ('rate_limit_enabled',  '1',   strftime('%s','now')*1000),
  ('rl_content_per_min',  '60',  strftime('%s','now')*1000),
  ('rl_hls_per_min',      '600', strftime('%s','now')*1000),
  ('rl_room_per_min',     '120', strftime('%s','now')*1000),
  ('auto_block_enabled',  '1',   strftime('%s','now')*1000),
  ('auto_block_threshold','3',   strftime('%s','now')*1000),
  ('auto_block_minutes',  '10',  strftime('%s','now')*1000);

-- 1.8.3 后台洞察：访客按日/地区聚合 + 安全事件留痕（只记行为/路径/地区，不记令牌或正文）
CREATE TABLE IF NOT EXISTS visit_daily (
  day        TEXT NOT NULL,
  ip         TEXT NOT NULL,
  hits       INTEGER NOT NULL DEFAULT 1,
  country    TEXT NOT NULL DEFAULT '',
  region     TEXT NOT NULL DEFAULT '',
  city       TEXT NOT NULL DEFAULT '',
  first_at   INTEGER NOT NULL,
  last_at    INTEGER NOT NULL,
  PRIMARY KEY (day, ip)
);
CREATE INDEX IF NOT EXISTS idx_visit_daily_day ON visit_daily(day);

CREATE TABLE IF NOT EXISTS security_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  kind       TEXT NOT NULL,
  ip         TEXT NOT NULL DEFAULT '',
  country    TEXT NOT NULL DEFAULT '',
  region     TEXT NOT NULL DEFAULT '',
  city       TEXT NOT NULL DEFAULT '',
  path       TEXT NOT NULL DEFAULT '',
  detail     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_security_events_at ON security_events(at DESC);
