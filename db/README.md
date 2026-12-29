# db/

Cloudflare D1 的表结构与迁移。

## 约定

- `db/*.sql` 是**当前完整结构**，新环境一次性建库时用。
- `db/migrations/NNNN_<name>.sql` 是**增量迁移**，已有环境按序号往上叠加。
- 每次改表：先写迁移文件，再同步更新对应的 `db/*.sql`，两边不能只改一个。

## 执行

```bash
# 本地
npx wrangler d1 execute only-us-rooms-apac --local  --file=db/migrations/0001_room_lease.sql

# 生产（先本地跑通再上）
npx wrangler d1 execute only-us-rooms-apac --remote --file=db/migrations/0001_room_lease.sql
```

## 已有迁移

| 编号 | 内容 | 影响 |
| --- | --- | --- |
| 0001 | `rooms.expires_at` 房间租约 | 老数据默认 0，等价于立即过期，上线后一次性清空历史死房间 |
| 0002 | `cms_search_cache` 搜索结果持久缓存 | 新增表，只存搜索 JSON 与过期时间，10 分钟 TTL；不占 Workers fetch 子请求额度 |
| 0003 | 评分池定时刷新（`cms_rating_pool_checks` / `cms_rating_pool_meta`） | 新增两张辅助表；评分池只增不减，过期条目降权不删 |

## rooms / presence

- `rooms` 一行 = 一个房号。`state` 是播放状态 JSON，`(clock, actor, seq)` 做 Lamport 全序裁决，只有更大的序才允许覆盖。
- `presence` 一行 = 一个在线客户端的心跳，`updated_at` 超过 30 秒即视为离线。
- `expires_at` 是房间租约：任何心跳把它推到 `now + 10min`。超过就等价于房间不存在，读取时顺手物理删除。
- 显式退出（`leave: true` + `final: true`）且房间里没有其他活跃心跳时，立即删除该房间。
