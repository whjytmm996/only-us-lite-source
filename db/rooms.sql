-- 一起看 Lite 房间同步表
-- 只保存播放状态与在线心跳，不保存视频内容、不保存用户身份信息。
-- clock / actor / seq 用于服务端按 Lamport 全序裁决并发写入，避免双端状态分叉。
-- expires_at 是房间租约：最后一次心跳之后 10 分钟到期，到期即视为房间不存在。
CREATE TABLE IF NOT EXISTS rooms (
  code TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 0,
  state TEXT,
  clock INTEGER NOT NULL DEFAULT 0,
  actor TEXT NOT NULL DEFAULT '',
  seq INTEGER NOT NULL DEFAULT 0,
  owner TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS presence (
  code TEXT NOT NULL,
  client_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (code, client_id)
);

CREATE INDEX IF NOT EXISTS presence_code_time ON presence (code, updated_at);
