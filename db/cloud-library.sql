-- 一起看 Lite 云端片库
-- 服务器只保存客户端加密后的密文，不保存直链、片名、观看进度明文。
-- auth_hash 是同步密码的 SHA-256；它只用于鉴权，不能反推出同步密码或解密片库。
CREATE TABLE IF NOT EXISTS cloud_libraries (
  id TEXT PRIMARY KEY,
  auth_hash TEXT NOT NULL,
  cipher_iv TEXT NOT NULL,
  cipher_text TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
