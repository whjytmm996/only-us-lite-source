-- 1.8.3 后台洞察与基础防护迁移（适用于已经运行 1.8.2 的库；新库直接用 db/access.sql）
-- 1) visits 补地区列（SQLite 不支持 ADD COLUMN IF NOT EXISTS，只跑一次）
ALTER TABLE visits ADD COLUMN region TEXT NOT NULL DEFAULT '';
ALTER TABLE visits ADD COLUMN city TEXT NOT NULL DEFAULT '';

-- 2) 按日/地区访问聚合（只保留 35 天）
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

-- 3) 安全事件留痕（最多保留最近 500 条，不记令牌/请求体）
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

-- 4) 自动临时封禁默认参数
INSERT OR IGNORE INTO app_config (key, value, updated_at) VALUES
  ('auto_block_enabled',   '1',  strftime('%s','now')*1000),
  ('auto_block_threshold', '3',  strftime('%s','now')*1000),
  ('auto_block_minutes',   '10', strftime('%s','now')*1000);
