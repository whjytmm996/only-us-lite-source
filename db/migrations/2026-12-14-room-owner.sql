-- 1.3.59：房间归属。只有建房的人能解散房间。
-- SQLite 不支持 ADD COLUMN IF NOT EXISTS；这条迁移只执行一次。
ALTER TABLE rooms ADD COLUMN owner TEXT NOT NULL DEFAULT '';
