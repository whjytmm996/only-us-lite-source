# Only Us 后台控制台 · 方案稿（V1 极简）

> 范围已拍板：**片源配置 + 健康总览 + 维护开关**，单管理员令牌门禁。
> 房间管理 / 房上限 / 速率限制 → 第二步，不在本期。
> 定位：两人私有放映室的 owner 控制面，**不是企业级后台**。账号 / 角色 / 报表 / 审计流水一律不做。

---

## 1. 目标与边界

**做**
- 片源（苹果 CMS 采集站）运行时增删改查 + 启停 + 排序 + 一键连通性测试，改完即生效，**不用重新部署**。
- 健康总览：复用现有 health 字段 + 源站清单 + 活跃房间数 + 当前配置。
- 维护开关：一键停服公告；HLS 代理紧急开关；搜索词长度上限可调。

**不做（本期）**
- 观众账号 / 登录体系（违背两人私有定位）。
- 房间强制关闭、房上限运行时调整、 per-IP 速率限制（第二步）。
- 图表、观影统计、审计日志、内容审核队列。

---

## 2. 架构落点（改哪些文件）

| 文件 | 改动 |
|---|---|
| `db/admin.sql`（新增） | 建 `cms_sources`、`app_config` 两表 + 种子 |
| `functions/lib/cms.ts` | `CMS_SOURCES` 改为运行时读 D1，JSON 留兜底种子 |
| `functions/lib/admin.ts`（新增） | 令牌校验、源站 CRUD、连通性测试、配置读写、总览 |
| `functions/api/[[path]].ts` | 挂 `/api/admin/*` 路由 + 令牌门禁 + 维护模式拦截 + 放开 admin 的 POST/PUT/DELETE |
| `src/App.tsx` | 加 `admin` 视图（`location.pathname === '/admin'` 触发） |
| `src/components/AdminPanel.tsx`（新增） | 令牌门 + 三 tab UI |
| `src/lib/admin-client.ts`（新增） | 封装 admin API 调用，令牌走 header |
| `wrangler.jsonc` | 无结构改动；`ADMIN_TOKEN` 走 secret，不写进文件 |

D1 绑定 `ROOM_DB` 已在，直接复用，不新增数据库。

---

## 3. D1 表结构

```sql
-- db/admin.sql
CREATE TABLE IF NOT EXISTS cms_sources (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  api        TEXT NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 1,
  sort       INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS app_config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 种子：把当前 cms-sources.json 三站搬进来
INSERT OR IGNORE INTO cms_sources (id, name, api, enabled, sort, updated_at) VALUES
  ('jyzy',  '金鹰资源', 'http://jyzyapi.com/provide/vod/',            1, 0, strftime('%s','now')*1000),
  ('ffzy',  '非凡资源', 'http://api.ffzyapi.com/api.php/provide/vod/', 1, 1, strftime('%s','now')*1000),
  ('wujin', '无尽资源', 'https://api.wujinapi.com/api.php/provide/vod/',1, 2, strftime('%s','now')*1000);

INSERT OR IGNORE INTO app_config (key, value, updated_at) VALUES
  ('maintenance',        '0',                    strftime('%s','now')*1000),
  ('maintenance_message','系统维护中，稍后再来',  strftime('%s','now')*1000),
  ('hls_proxy_enabled',  '1',                    strftime('%s','now')*1000),
  ('cms_max_query_len',  '80',                   strftime('%s','now')*1000);
```

迁移命令：`npx wrangler d1 execute only-us-rooms-apac --remote --file=db/admin.sql`

---

## 4. 运行时配置项（app_config）

| key | 默认 | 生效点 | 说明 |
|---|---|---|---|
| `maintenance` | `0` | 路由入口 | `1` 时公开内容路由返回 503 维护公告 |
| `maintenance_message` | 系统维护中… | 同上 | 公告文案 |
| `hls_proxy_enabled` | `1` | `/api/hls` | `0` 时代理返回 503，播放器回退直连（**http 流将不可播**，仅紧急用） |
| `cms_max_query_len` | `80` | `/api/cms/search` | 默认 80；超过 40 字且含资源编码时自动按编码检索 |

**只允许白名单 key 写入**，杜绝任意键注入。

---

## 5. Admin API 清单

全部挂在 `/api/admin/*`，**统一要求 `x-admin-token` 头**（见 §6）。

| 方法 | 路径 | 入参 | 返回 |
|---|---|---|---|
| GET | `/api/admin/overview` | — | health 字段 + 源站行 + 活跃房间数 + 当前 config |
| GET | `/api/admin/sources` | — | 全部源站（含停用），按 sort |
| POST | `/api/admin/sources` | `{name, api, id?}` | 新建行；api 必须 http(s) 合法 URL |
| PUT | `/api/admin/sources/:id` | `{name?, api?, enabled?, sort?}` | 更新行 |
| DELETE | `/api/admin/sources/:id` | — | 删除行 |
| POST | `/api/admin/sources/test` | `{api}` 或 `{id}` | `{ok, count, ms, error}`，复用 `fetchSource` 探一次 |
| GET | `/api/admin/config` | — | 全部 config |
| PUT | `/api/admin/config` | `{key, value}` | 仅白名单 key；写入即生效 |

- 总览**不自动连探所有源站**（避免慢），连通性靠 test 按钮按需触发。
- 活跃房间数：`SELECT COUNT(*) FROM rooms WHERE updated_at > now-10min`，只读。
- 源站 test 复用现有 `fetchSource`（4.5s 超时隔离），返回真实耗时与条数。

---

## 6. 门禁与安全

- `ADMIN_TOKEN` 存 Cloudflare secret：`npx wrangler pages secret put ADMIN_TOKEN --project-name only-us-lite`。**不进仓库、不进 wrangler.jsonc、不进 URL、不打日志。**
- 路由入口：`path.startsWith('/admin')` → 取 `x-admin-token`，与 `env.ADMIN_TOKEN` **常数时间比较**。
  - secret 未配置 → 503 `admin_not_configured`（**fail-closed**，绝不裸奔）。
  - 不匹配 → 401 `unauthorized`。
- 令牌高熵（≥32 字节随机），暴力破解不现实；可选加 per-IP 401 节流（第二步）。
- 前端令牌存 `sessionStorage`，关页即清；仅经 header 发送，杜绝 CSRF（无 cookie 鉴权）。
- admin 路由放开 POST/PUT/DELETE（现有 method 守卫只放行 room/library，需扩展）。
- 公开 API 与 admin 完全隔离：无令牌碰不到任何写接口。

---

## 7. searchCms 改造（核心，绝不因后台挂而搜不了片）

```
loadSources(env):
  rows = D1: SELECT id,name,api FROM cms_sources WHERE enabled=1 ORDER BY sort
  if rows 非空 → 用 rows
  else / D1 异常 → 回退打包的 cms-sources.json（兜底种子）
```

- `searchCms` 开头调 `loadSources` 替代常量 `CMS_SOURCES`；其余并行探测 / 去重 / 排序逻辑**原样不动**。
- 源站清单可加 ~30s isolate 内缓存，省每次搜索一次 D1 读（可选，非必须）。
- 路由层 120s 搜索缓存不变。

---

## 8. 维护模式行为（明确定义，避免误伤）

`maintenance=1` 时：
- **拦截**：`/cms/search`、`/catalog/*`、`/hls` → 503 `{code:'maintenance', error: maintenance_message}`。
- **放行**：`/api/health`、`/api/admin/*`、`/room/*`（**已在播的房间不断线**，不掀桌子）。
- 前端目录 / 搜索区显示维护公告条。
- 目的：停新内容分发，而非踢掉正在看的两个人。

---

## 9. 前端 /admin

- `App.tsx`：`view` 增加 `'admin'`；`location.pathname === '/admin'` 时进入（Pages 默认 SPA fallback 会回 index.html，零路由配置）。
- `AdminPanel.tsx`：
  - 未持令牌 → 令牌输入门（磨砂玻璃卡片，Apple 风）。
  - 持令牌 → 三 tab：**片源** / **安全与限制** / **总览**。
  - 片源 tab：列表（名称 / api / 启停开关 / 排序 / 测试按钮 / 编辑 / 删除）+ 新增表单；测试按钮显示「在线 N 条 · Xms」或错误。
  - 安全 tab：维护开关 + 公告文案 + HLS 代理开关 + 搜索长度。
  - 总览 tab：health 灯 + 活跃房间数 + 源站状态。
- 风格沿用现有磨砂玻璃 / 极简，无图表无报表。
- 入口不在主导航暴露（owner 直接访问 `/admin`），观众无感。

---

## 10. 实施步骤 + 验证清单

1. 写 `db/admin.sql`，本地 `wrangler d1 execute --local` 验证建表 + 种子。
2. `functions/lib/admin.ts` + 路由挂载 + 门禁 + 维护拦截。
3. `cms.ts` 接 `loadSources` + 兜底。
4. 前端 `AdminPanel` + `admin-client` + `App.tsx` 视图。
5. `npm run build`（tsc + vite + worker）必须全绿。
6. **本地实测**：
   - 无令牌访问 admin → 401；错令牌 → 401；未配 secret → 503。
   - 增 / 改 / 启停 / 删源站 → `searchCms` 即时反映；D1 清空 → 回退 JSON 仍可搜。
   - test 按钮返回真实耗时 / 条数。
   - 维护开关 → 公开内容 503、房间不断、admin/health 放行。
   - 搜索长度上限生效。
7. 部署生产（`--branch main`）+ 设 secret + 远程迁移。
8. 生产复测门禁与源站热更新；同步 GitHub 公开仓（脱敏）+ 云服务器（先备份核 sha256）。

---

## 11. 风险与回滚

- **D1 读失败**：`loadSources` 兜底 JSON，搜索不受影响。
- **后台配错源站**：test 按钮先验后存；停用而非删除可秒恢复。
- **维护误开**：admin/health 始终放行，owner 随时关。
- **令牌泄露**：secret 轮换即失效；常数时间比较 + 高熵。
- **回滚**：本期不动现有播放 / 房间 / 同步链路，admin 为纯增量；出问题直接下线 `/admin` 路由 + 维护开关归 0，主站无感。versions/ 留快照。

---

## 12. 第二步（可选，不在本期）

- **房上限运行时可调**：硬上限在 `functions/lib/room.ts:228`（`activeIds.length >= 2`，Functions 侧，**不在 DO**），读 `app_config.room_cap` 即可干净生效。
- **per-IP 速率限制**：`/cms/search`、`/hls`、admin 401 节流，新增轻量中间件（D1 或 DO 计数）。
- **房间管理**：活跃房间列表 + 强制关房（删 D1 行 + presence；活动 socket 待断开）。

---

*确认本稿后动手；任何一处要改，先说再建。*