-- 1.3.39 批量导入 + 自动整理：源站扩展列
-- D1 不支持 ADD COLUMN IF NOT EXISTS，逐条执行、重复执行报 duplicate column 可忽略。
ALTER TABLE cms_sources ADD COLUMN site TEXT;
ALTER TABLE cms_sources ADD COLUMN total INTEGER;
ALTER TABLE cms_sources ADD COLUMN kind TEXT;
ALTER TABLE cms_sources ADD COLUMN origin TEXT;
ALTER TABLE cms_sources ADD COLUMN is_adult INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cms_sources ADD COLUMN last_ok INTEGER;
ALTER TABLE cms_sources ADD COLUMN last_ms INTEGER;
ALTER TABLE cms_sources ADD COLUMN last_checked INTEGER;
ALTER TABLE cms_sources ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_cms_sources_enabled ON cms_sources (enabled, sort);
