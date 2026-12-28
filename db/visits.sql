-- 访客记录：只记页面导航（GET + HTML），一个 IP 一行，命中次数自增。
CREATE TABLE IF NOT EXISTS visits (
  ip TEXT PRIMARY KEY,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  hits INTEGER NOT NULL DEFAULT 1,
  ua TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  last_path TEXT NOT NULL DEFAULT '/'
);
CREATE INDEX IF NOT EXISTS visits_last_at ON visits(last_at DESC);
