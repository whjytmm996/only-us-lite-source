-- 1.3.13 房间租约：给 rooms 加过期时间，让空房间自动回收。
-- 老数据默认 0 = 立即过期，正好一次性清掉历史遗留的房间行。
ALTER TABLE rooms ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;
