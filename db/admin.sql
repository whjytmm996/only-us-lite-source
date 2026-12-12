-- Only Us 后台控制台 V1：运行时片源清单 + 键值配置
-- 复用现有 ROOM_DB，不新增数据库。只存配置与源站，不存影片内容、不存用户身份。

CREATE TABLE IF NOT EXISTS cms_sources (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  api        TEXT NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 1,
  sort       INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS app_config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 种子：把构建期 cms-sources.json 三站搬进运行时清单
INSERT OR IGNORE INTO cms_sources (id, name, api, enabled, sort, updated_at) VALUES
  ('jyzy',  '金鹰资源', 'http://jyzyapi.com/provide/vod/',             1, 0, strftime('%s','now')*1000),
  ('ffzy',  '非凡资源', 'http://api.ffzyapi.com/api.php/provide/vod/',  1, 1, strftime('%s','now')*1000),
  ('wujin', '无尽资源', 'https://api.wujinapi.com/api.php/provide/vod/',1, 2, strftime('%s','now')*1000);

-- 默认运行时配置（白名单 key，见 functions/lib/admin.ts）
INSERT OR IGNORE INTO app_config (key, value, updated_at) VALUES
  ('maintenance',         '0',                   strftime('%s','now')*1000),
  ('maintenance_message', '系统维护中，稍后再来', strftime('%s','now')*1000),
  ('hls_proxy_enabled',   '1',                   strftime('%s','now')*1000),
  ('cms_max_query_len',   '40',                  strftime('%s','now')*1000);

-- 1.3.35 运营模块：片源测速流水（只记手动测速，不在搜索链路上写）
CREATE TABLE IF NOT EXISTS cms_probe_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  ok        INTEGER NOT NULL,
  ms        INTEGER NOT NULL,
  count     INTEGER NOT NULL DEFAULT 0,
  error     TEXT,
  at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cms_probe_at ON cms_probe_log (at DESC);
CREATE INDEX IF NOT EXISTS idx_cms_probe_source ON cms_probe_log (source_id, id DESC);