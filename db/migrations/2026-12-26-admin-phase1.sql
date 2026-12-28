-- 后台重做 第1期：片目库 / 线路表 / 分类词表 / 推荐位 / 工单 / 巡检
CREATE TABLE IF NOT EXISTS titles (
  id TEXT PRIMARY KEY,
  canonical_title TEXT NOT NULL,
  original_title TEXT,
  year INTEGER,
  media_type TEXT NOT NULL DEFAULT 'movie',
  tmdb_id INTEGER,
  tmdb_media_type TEXT,
  tmdb_match_status TEXT NOT NULL DEFAULT 'unmatched',
  tmdb_match_confidence REAL,
  poster_url TEXT,
  poster_source TEXT NOT NULL DEFAULT 'none',
  poster_width INTEGER,
  poster_height INTEGER,
  backdrop_url TEXT,
  rating_value REAL,
  rating_source TEXT NOT NULL DEFAULT 'none',
  rating_votes INTEGER,
  synopsis TEXT,
  duration_min INTEGER,
  genres_standard TEXT NOT NULL DEFAULT '[]',
  moods TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  hero_eligible INTEGER NOT NULL DEFAULT 0,
  playable_line_count INTEGER NOT NULL DEFAULT 0,
  clean_line_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_titles_title ON titles (canonical_title);
CREATE INDEX IF NOT EXISTS idx_titles_year ON titles (year);
CREATE INDEX IF NOT EXISTS idx_titles_tmdb ON titles (tmdb_id);
CREATE INDEX IF NOT EXISTS idx_titles_status ON titles (status, media_type);

CREATE TABLE IF NOT EXISTS title_lines (
  id TEXT PRIMARY KEY,
  title_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_title_ref TEXT,
  quality_label TEXT,
  resolution TEXT,
  duration_sec INTEGER,
  playable_status TEXT NOT NULL DEFAULT 'unknown',
  last_probe_at INTEGER,
  first_frame_ms INTEGER,
  fail_count INTEGER NOT NULL DEFAULT 0,
  cleanliness_override TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  demoted INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  episode_map_status TEXT NOT NULL DEFAULT 'unknown',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_title_lines_title ON title_lines (title_id, enabled);
CREATE INDEX IF NOT EXISTS idx_title_lines_source ON title_lines (source_id);

CREATE TABLE IF NOT EXISTS category_mappings (
  id TEXT PRIMARY KEY,
  source_category_raw TEXT NOT NULL,
  standard_genre TEXT,
  media_type TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  title_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_category_mappings_raw ON category_mappings (source_category_raw, media_type);

CREATE TABLE IF NOT EXISTS recommendation_slots (
  id TEXT PRIMARY KEY,
  slot_key TEXT NOT NULL,
  title_id TEXT NOT NULL,
  rank INTEGER NOT NULL DEFAULT 0,
  starts_at INTEGER,
  ends_at INTEGER,
  pinned INTEGER NOT NULL DEFAULT 0,
  validation_snapshot TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recommendation_slots_slot ON recommendation_slots (slot_key, rank);

CREATE TABLE IF NOT EXISTS feedback_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  type TEXT NOT NULL,
  title_id TEXT,
  line_id TEXT,
  source_id TEXT,
  room_code_hash TEXT,
  reporter_role TEXT,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  resolution_action TEXT,
  resolved_at INTEGER,
  resolved_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_feedback_tickets_status ON feedback_tickets (status, at DESC);
CREATE INDEX IF NOT EXISTS idx_feedback_tickets_line ON feedback_tickets (line_id, status);

CREATE TABLE IF NOT EXISTS probe_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  checked_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_probe_runs_scope ON probe_runs (scope, id DESC);
