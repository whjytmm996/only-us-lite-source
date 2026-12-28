-- 后台重做 A 批：三点抽检记录 + 反馈时间点/位置 + 线路级干净度可回查
-- 可回滚：DROP TABLE line_cleanliness_checks；feedback_tickets 新增列保留不影响旧代码读取。
CREATE TABLE IF NOT EXISTS line_cleanliness_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title_id TEXT,
  title_name TEXT,
  line_id TEXT NOT NULL,
  source_id TEXT NOT NULL DEFAULT '',
  source_name TEXT,
  checkpoint TEXT NOT NULL CHECK(checkpoint IN ('start','mid','end')),
  result TEXT NOT NULL CHECK(result IN ('clean','dirty')),
  time_sec INTEGER,
  note TEXT,
  checked_by TEXT NOT NULL DEFAULT 'manual',
  checked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lcc_line ON line_cleanliness_checks (line_id, checkpoint, checked_at DESC);
CREATE INDEX IF NOT EXISTS idx_lcc_title ON line_cleanliness_checks (title_id, checked_at DESC);
CREATE INDEX IF NOT EXISTS idx_lcc_at ON line_cleanliness_checks (checked_at DESC);

ALTER TABLE feedback_tickets ADD COLUMN title_name TEXT;
ALTER TABLE feedback_tickets ADD COLUMN checkpoint TEXT;
ALTER TABLE feedback_tickets ADD COLUMN time_sec INTEGER;
