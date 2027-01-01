-- Only Us 播放遥测（1.8.2）
-- 只存线路 id、路径、首帧/卡顿耗时、错误分类与版本，不存片名、URL、IP、房间号。
-- 30 天滚动清理（记录写入时 2% 概率触发）。
CREATE TABLE IF NOT EXISTS playback_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  line_id     TEXT NOT NULL,
  source_id   TEXT NOT NULL DEFAULT '',
  kind        TEXT NOT NULL,              -- startup | rebuffer | fatal
  ok          INTEGER NOT NULL DEFAULT 0,
  path        TEXT NOT NULL DEFAULT '',   -- direct | proxy
  ms          INTEGER NOT NULL DEFAULT 0,
  reason      TEXT NOT NULL DEFAULT '',
  http_status INTEGER NOT NULL DEFAULT 0,
  version     TEXT NOT NULL DEFAULT '',
  film_key    TEXT NOT NULL DEFAULT '',     -- 影片键（哈希 key，不存片名）
  confirmed   INTEGER NOT NULL DEFAULT 0    -- 1 = 已确认首帧 + 连续播放 5 秒
);

CREATE INDEX IF NOT EXISTS idx_playback_events_at ON playback_events (at DESC);
CREATE INDEX IF NOT EXISTS idx_playback_events_line ON playback_events (line_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_playback_events_film_at ON playback_events (film_key, at DESC);