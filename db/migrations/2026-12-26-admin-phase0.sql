-- 后台重做 第0期：结构化干净度 + 源站去重字段 + 字段级审计
ALTER TABLE cms_sources ADD COLUMN cleanliness TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE cms_sources ADD COLUMN cleanliness_source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE cms_sources ADD COLUMN cleanliness_updated_at INTEGER;
ALTER TABLE cms_sources ADD COLUMN cleanliness_note TEXT;
ALTER TABLE cms_sources ADD COLUMN dedupe_key TEXT;
ALTER TABLE cms_sources ADD COLUMN merged_into_id TEXT;

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_at ON audit_logs (at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_entity ON audit_logs (entity_type, entity_id, at DESC);

-- 迁移旧配置名单：3 条脏源、1 条已验证干净源
UPDATE cms_sources SET cleanliness = 'dirty', cleanliness_source = 'manual', cleanliness_updated_at = CAST(strftime('%s','now') AS INTEGER) * 1000,
  cleanliness_note = '迁移自旧黑名单（经用户实测确认）'
WHERE id IN ('smxk5u7xq9gpl','smx70m6s64qei','smxk5u7xqz4m2') OR name IN ('艾旦资源站','豪华资源','豪华资源站');
UPDATE cms_sources SET cleanliness = 'clean', cleanliness_source = 'manual', cleanliness_updated_at = CAST(strftime('%s','now') AS INTEGER) * 1000,
  cleanliness_note = '迁移自旧白名单（人工抽检过首帧）'
WHERE id IN ('smx70r8yfjapm') OR name IN ('魔都资源站');

-- 成人源显式标记复核
UPDATE cms_sources SET is_adult = 1 WHERE id IN ('smxk5u7xq303g','smxk5u7xqj8xz','smxk5u7xq6zd8','smxk5u7xqh6jg','smxk5u7xq14qbt','smxk5u7xq1hvax','smxk5u7xq1nxeo','smxk5u7xq1o629');
