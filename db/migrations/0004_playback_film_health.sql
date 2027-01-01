-- 1.9.20：播放遥测增加影片键与 5 秒确认标记，按「影片 × 线路」统计 24h 真实成功率与熔断状态。
ALTER TABLE playback_events ADD COLUMN film_key TEXT NOT NULL DEFAULT '';
ALTER TABLE playback_events ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_playback_events_film_at ON playback_events (film_key, at DESC);
CREATE INDEX IF NOT EXISTS idx_playback_events_line_at ON playback_events (line_id, at DESC);
