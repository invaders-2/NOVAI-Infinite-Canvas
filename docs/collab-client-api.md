# 画布云端协作 · 本机接口清单（给前端 UI / transport 对照用）

> 版本：2026-12-14，分支 feat/cloud-collab-1214。字段与错误码以此为准（与网关 `docs/collab-api.md` 对齐）。
> 前端**只连本机**，不接触云令牌；所有网关请求由本机 Python 后端带 `Authorization: Bearer` 转发。

## 0. 约定

- 本机后端前缀：`/api/cloud/collab/*`（HTTP）与 `/api/cloud/collab/rooms/{room_id}/ws`（WebSocket）。
- 只服务设备主人：非本机回环来源一律 `403 {"code": "host_only"}`；WS 在握手内判定，非回环直接 `close 1008`。
- 必须已登录 NOVAI 云账号：未登录统一 `401 {"code": "CLOUD_SESSION_EXPIRED", "detail": "请先登录 NOVAI 账号"}`（与其它 `/api/cloud/*` 一致）。
- 网关返回 401 时本机自动清云登录（drop_session），前端按「登录已过期」处理。
- 错误体统一：`{"code": "...", "detail": "中文人话"}`；`code` 给程序判断，`detail` 直接显示。
- 时间字段是 Unix 秒（`ts` 例外为毫秒）；房间 id 是 32 位小写 hex；邀请码是 10 位易读大写（`23456789ABCDEFGHJKMNPQRSTUVWXYZ`）。
- 本机后端会做超时/网络错误映射：`503 cloud_unreachable`（连不上云服务），文案已带原因。

## 1. 本机画布记录里的 collab 字段

发起 / 加入协作都会在画布 JSON 里写一条 `collab`，画布列表（`GET /api/canvases`）每条记录通过白名单带出：

```json
"collab": {
  "room_id": "3f2a…（32 hex）",
  "role": "owner" | "editor" | "viewer",
  "owner": true | false,
  "canvas_title": "我的画布",
  "status": "open" | "closed"
}
```

没有协作时该字段是 `null`。语义：

- `status=open`：正在协作，打开画布应注入云端 transport（`ctl.collab.addTransport(...)`）。
- `status=closed`：房主结束 / 自己被移出 / 自己退出后由后端落盘；**画布内容原样保留**，UI 显示「协作已结束，这份已保存在本机」。
- `role=viewer`：只读成员，UI 显示「只读」，`sendOp` 不发。
- 写入口只有后端的「建房 / 加入 / 退出 / 结束 / WS 收到 removed|room_closed」；前端不要自己写 `collab` 字段（没有 PATCH 端点）。

## 2. HTTP 接口总表

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| POST | `/api/cloud/collab/rooms` | 用本机画布发起协作 |
| GET | `/api/cloud/collab/rooms/mine` | 我的协作房间 + 本机是否已有画布 |
| GET | `/api/cloud/collab/rooms/{room_id}` | 房间详情 + 成员 / 在线 |
| POST | `/api/cloud/collab/rooms/{room_id}/invite-friends` | 邀请好友 |
| POST | `/api/cloud/collab/rooms/{room_id}/invite-link` | 生成邀请链接 |
| POST | `/api/cloud/collab/join` | 用邀请码加入 |
| POST | `/api/cloud/collab/rooms/{room_id}/join` | 好友邀请卡加入（已是成员） |
| DELETE | `/api/cloud/collab/rooms/{room_id}/members/{user_id}` | 踢人 / 退出 |
| POST | `/api/cloud/collab/rooms/{room_id}/close` | 房主结束协作 |
| GET | `/api/cloud/collab/rooms/{room_id}/snapshot` | 拉最新快照 |
| PUT | `/api/cloud/collab/rooms/{room_id}/snapshot?seq=N` | 上传整份快照 |
| POST | `/api/cloud/collab/rooms/{room_id}/media/upload` | 本机素材传云端中转 |
| GET/POST | `/api/cloud/collab/rooms/{room_id}/media/{media_id}/fetch` | 拉回素材落本机 |
| POST | `/api/cloud/collab/rooms/{room_id}/media/{media_id}/received` | 确认收到（转发网关） |
| POST | `/api/cloud/collab/rooms/{room_id}/media/{media_id}/request` | 请求对方重传 |
| POST | `/api/cloud/collab/media/import` | 上游生成结果直链落本机 |
| WS | `/api/cloud/collab/rooms/{room_id}/ws` | 实时协作双向代理 |

## 3. 房间接口

### POST /api/cloud/collab/rooms

请求：

```json
{"canvas_id": "c123", "title": "可选，覆盖画布标题"}
```

行为：读本机画布（需要管理权限）→ 网关建房 → 上传 `seq=0` 快照（**canvas-next 文档**，见第 6 节）→ 本机画布写 `collab`。
每人最多 5 个 open 房间（网关管）。

响应 `200`：

```json
{
  "room": { "id": "3f2a…", "owner_id": 12, "canvas_title": "我的画布", "status": "open",
            "role": "owner", "snapshot_seq": 0, "snapshot_bytes": 12345,
            "member_count": 1, "online": 1, "members": [ … ] },
  "role": "owner",
  "canvas_id": "c123",
  "snapshot_uploaded": true,
  "warning": ""
}
```

`snapshot_uploaded=false`（附 `warning`）表示房间建好了但首份快照没传上去（例如画布超过 20MB、网关抖动）。
这不影响后续：transport 连上后按收到的 `seq` 正常上传即可。UI 可以忽略这两个字段。

错误：`400 invalid_canvas`、`403 canvas_forbidden`（需要管理权限）、`404 canvas_not_found`、
`409 too_many_rooms`（「最多同时开 5 个协作房间」）、`413 payload_too_large`、`401 CLOUD_SESSION_EXPIRED`。

### GET /api/cloud/collab/rooms/mine

响应 `200`：

```json
{"rooms": [
  { …网关 room 原字段…,
    "local_exists": true,
    "local_canvas_id": "c123" | "" }
]}
```

`local_exists` / `local_canvas_id` 是本机补充字段：本机是否有这张协作画布（回收站不算）。
没有就说明用户换了电脑 / 删了画布，UI 可以提示「加入后在本机新建一份」。

### GET /api/cloud/collab/rooms/{room_id}

成员可用。响应：`{"room": { …room + members[]，成员带 online… }}`。

错误：`403 not_member`、`404 room_not_found`、`400 invalid_room_id`。

### POST /api/cloud/collab/rooms/{room_id}/invite-friends

只有房主可邀请；只能邀请自己的好友。

```json
{"user_ids": [23, 34], "role": "editor"}
```

`role`：`editor` | `viewer`；`user_ids` 非空、去重、最多 50。

响应 `200`（网关原样）：

```json
{"invited": [{"user_id": 23, "role": "editor", "message_id": 88}],
 "skipped": [34], "room": { … }}
```

错误：`400 invalid_user_ids` / `invalid_user_id` / `invalid_role` / `too_many_invitees`、
`403 not_owner` / `not_friends`、`404 room_not_found`、`409 room_closed`。

### POST /api/cloud/collab/rooms/{room_id}/invite-link

只有房主可建。

```json
{"role": "editor", "expires_in_days": 7}
```

`role` 默认 `editor`；`expires_in_days` 默认 7，范围 1–30。

响应 `200`（本机拍平，前端直接用）：

```json
{"code": "GK4KUA8RJR",
 "url": "novai://collab/GK4KUA8RJR",
 "room_id": "3f2a…",
 "role": "editor",
 "expires_at": 1765604800,
 "created_at": 1765000000}
}
```

错误：`400 invalid_role` / `invalid_expires`、`403 not_owner`、`404 room_not_found`、`409 room_closed`。

## 4. 加入

两个入口返回结构**完全一样**：

```json
{"room": { …room… }, "role": "editor", "canvas_id": "c456",
 "created": true, "snapshot_seq": 12}
}
```

`created=true` 表示本次新建了本机画布；`false` 表示本机已有这张协作画布，直接复用（例如重复点邀请卡）。
`snapshot_seq` 只在新建时出现（没有快照时为 0）。

新画布：

- 标题 `"<canvas_title>（协作）"`（截断到 80 字），kind 固定 `classic`；
- 内容来自云端快照：`nodes`、`connections`（快照里没有 `connections` 时把 `edges` 映射过来）、
  `settings`、`viewport`；快照里有 `comments` / `logs` 也一并保留；
- 归属当前登录用户，出现在 `GET /api/canvases`，记录带 `collab`；
- 快照里的 `id` / `owner_id` / `deleted_at` **不采用**（由本机决定）。

### POST /api/cloud/collab/join

```json
{"code": "GK4KUA8RJR"}
```

`code` 也接受整串 `novai://collab/<code>`，大小写与空格不敏感（与网关同口径）。

错误：`400 invalid_invite_code`、`404 invite_not_found`、`410 invite_expired` / `invite_revoked` /
`room_closed`。

### POST /api/cloud/collab/rooms/{room_id}/join

好友邀请卡 / 已在成员列表的场景：**不需要邀请码**。本机先 `GET /rooms/{id}` 确认成员身份再拉快照建画布。

错误：`403 not_member`、`404 room_not_found`、`410 room_closed`（网关 detail 会返回「协作已结束」）。

> 邀请卡前端流程建议：有 `room_id` 先调 `/rooms/{room_id}/join`；失败且手上有邀请码，再调 `/join {code}`。

## 5. 成员 / 结束

### DELETE /api/cloud/collab/rooms/{room_id}/members/{user_id}

- `user_id` = 房主删别人 = 踢人；
- `user_id` = 自己 = 退出。

响应 `200`（网关原样）：`{"ok": true, "removed": 34, "left": false}`。

本机副作用：`left=true`（自己退出）时把本机该房间画布的 `collab.status` 改成 `closed`，内容保留。

错误：`403 not_owner`（非房主踢别人）、`404 room_not_found` / `member_not_found`、
`409 owner_cannot_leave`（「房主不能退出，请结束协作」）。

### POST /api/cloud/collab/rooms/{room_id}/close

只有房主。响应 `200`：`{"ok": true, "room": { …status=closed… }}`。

本机副作用：把本机该房间画布的 `collab.status` 改成 `closed`（内容保留）。
其它成员由 WS 的 `error{code:"room_closed"}` + `close 4403` 感知，本机代理同样会标记。

错误：`403 not_owner`、`404 room_not_found`。

## 6. 快照

### GET /api/cloud/collab/rooms/{room_id}/snapshot

响应 `200`：

```json
{"doc": { …快照 JSON 对象原样… }, "seq": 128}
}
```

- `seq` 来自网关响应头 `X-Collab-Seq`（`0` 表示首份快照 / 还没有 op）。
- 网关还没有快照时（`snapshot_missing`）返回 `{"doc": {}, "seq": 0}`，前端当空文档处理即可。
- `doc` 不剥任何字段。

错误：`403 not_member`、`404 room_not_found`、`410 room_closed`。

### PUT /api/cloud/collab/rooms/{room_id}/snapshot?seq=N

- `seq` 必填（`>= 0`），一般是客户端当前收到的最大 `seq`；建房首份快照用 `0`。
- Body：整份画布 JSON，`Content-Type: application/json`，**≤ 20MB**（未压缩）。后端原样转发，不解析、不剥字段。
- 推荐的快照结构与 `POST /rooms` 上传的一致（见下节），这样任何人加入都能落到本机画布。

响应 `200`（网关原样）：

```json
{"ok": true, "seq": 128, "snapshot_seq": 128,
 "snapshot_bytes": 5242880, "stored_bytes": 812345}
}
```

错误：`400 invalid_seq` / `invalid_json`、`403 not_member` / `read_only`、`404 room_not_found`、
**`409 snapshot_seq_stale`**（比云端已存快照旧；transport 直接丢弃这次上传即可）、
`413 payload_too_large`、`410 room_closed`。

### 快照文档结构（transport 上传时用）

统一用**前端 canvas-next 文档形状**（与 `maybeUploadSnapshot` 上传的一致）：

```json
{"title": "我的画布", "icon": "🧩",
 "nodes": [ …CanvasNode（必须有 kind）… ],
 "edges": [ {"id": "e1", "from": "n1", "to": "n2", "fromSide": "right"} ],
 "comments": [ …CanvasComment… ],
 "settings": { "gridSnap": false, "hideEdges": false, "batchMode": "variants", "voiceEnabled": false },
 "viewport": {"x": 0, "y": 0, "scale": 1}
}
```

- `POST /rooms` 建房首份快照由本机把 classic 画布（`nodes` + `connections`）转换后上传：
  节点 `type` → `kind`（照 `novaiBackend.legacyKind` 映射）、首张媒体图补 `url`、老节点原字段放 `data.legacy`；
  `connections` → `edges`（`id/from/to` 必有，`fromSide` 只在 `left`/`right` 时带，自连与悬空边丢弃）。
- `PUT` 接受任意 JSON 对象（原样中转，不重新解析）；transport 直接传自己的 `{nodes, edges, comments, settings}` 即可。
- `GET` 返回给前端前统一成上面的形状：网关里若是旧的 classic `{nodes, connections}` 快照，会自动转成 `edges`。
- 加入的人：`edges` 会映射回本机画布的 `connections`（本机画布格式），节点原样落盘；`comments` 一并保留。

## 7. 素材

云端只中转，不长期存；画布里的素材最终都在各自电脑。

### POST /api/cloud/collab/rooms/{room_id}/media/upload

```json
{"url": "/assets/uploads/x.png"}
```

`url` 支持：`/assets/...`、`/output/...`、`file://...`、以及**素材目录内**的绝对路径
（`ASSETS_DIR` / `ASSET_LIBRARY_DIR` / `OUTPUT_DIR` 里面；其它绝对路径一律 `404`，防止读任意本机文件）。

后端流程：解析真实文件 → 算 sha256 → 网关 `media/ticket` → 流式 `PUT` 上传（不 base64、不整包进内存）→
网关 `media/complete`。单文件上限 **1GB**，每房间合计 5GB（网关）。

响应 `200`：

```json
{"media_id": "9c1f…（32 hex）", "size": 20817,
 "sha256": "<64 hex>", "name": "x.png"}
}
```

允许的 `content_type`：`image/*`、`audio/*`、`video/mp4`、`video/webm`（与网关一致）。
`.mov` / `.flv` 等暂不支持（`400 invalid_content_type`，不谎报类型）。

错误：`404 media_not_found`、`400 invalid_size` / `invalid_content_type`、`413 payload_too_large`、
`413 room_quota_exceeded`、`503 storage_unavailable`、`410 room_closed`。
失败语义：网关没有删除票据的接口；上传失败后那条记录会在网关 24 小时后自动清掉，重试请重新走 ticket。

### GET 或 POST /api/cloud/collab/rooms/{room_id}/media/{media_id}/fetch

从网关流式拉回字节 → 写进本机素材目录（`/assets/uploads/...`）→ 自动调网关 `received`。

响应 `200`：

```json
{"url": "/assets/uploads/up_xxx_x.png", "media_id": "9c1f…",
 "name": "x.png", "received": true}
}
```

`received=false` 只表示「确认收到」这一步失败（素材已在本机，不影响用），可稍后重发 received。

错误：`422 media_unsupported`（本机存不下这种格式，detail 给原因）、`404 not_found`、
`410 media_expired` / `room_closed`、`502 collab_bad_redirect`、`503 cloud_unreachable`。

### POST /api/cloud/collab/rooms/{room_id}/media/{media_id}/received

转发网关：`{"ok": true, "media_id": "…", "pending": [34], "deleted": false}`。

### POST /api/cloud/collab/rooms/{room_id}/media/{media_id}/request

超过 24 小时 / 对象已被清理时请求重传：`{"ok": true, "media_id": "…", "notified": [12], "holders": [12, 23]}`。
`notified` 为空说明持有者都不在线。

### POST /api/cloud/collab/media/import

协作中收到「上游生成结果直链」（会过期）时，由本机后端流式下载落盘，换成稳定本机地址。

```json
{"url": "https://…生成结果直链…"}
```

响应 `200`：

```json
{"url": "/assets/uploads/up_xxx_x.png", "size": 20817, "name": "x.png"}
}
```

安全约束（防 SSRF，前端不要绕开）：

- 只允许 `http` / `https`，端口只能是 80/443（或默认），地址不能带账号密码；
- 主机必须在白名单内（后缀匹配）：`apimart.ai`、`apib.ai`、`getapib.org`、`myqcloud.com`、
  `novai.club`、`novai.site`，加当前网关域名；测试 / 自建部署可用环境变量
  `NOVAI_COLLAB_IMPORT_HOSTS`（逗号分隔）追加；
- 每一跳 302 都重新校验主机（最多 3 跳），解析出的 IP 必须是公网地址（内网 / 回环一律拒绝）；
- 流式下载，单文件上限 1GB，不整包进内存；
- DNS 校验在发起请求前解析一次（防解析到内网），白名单域名本身由 NOVAI 控制，重绑定窗口不是主威胁；
- 传 `/assets/...`、`/output/...`、`file://` 时直接走本机素材落盘，不联网。

错误：`400 media_url_invalid`、`403 media_host_not_allowed`、`413 payload_too_large`、
`502 media_download_failed` / `media_redirect_loop` / `media_host_unresolved`、`503 media_unreachable`、
`422 media_unsupported`、`500 media_write_failed`。

## 8. WebSocket 代理

```text
ws://127.0.0.1:<本机端口>/api/cloud/collab/rooms/<room_id>/ws
```

- 前端**只连本机、不带令牌**（同源即可，不需要 `?token=`）；本机用云端令牌带 `Authorization: Bearer` 连网关
  `/v1/collab/rooms/<room_id>/ws`。
- 代理是**哑管道**：双向原样转发文本 / 二进制帧，不改消息内容、不注入消息；网关的关闭码原样转给前端。
- 非本机来源：先收到 `{"type":"error","code":"host_only"}`，再 `close 1008`。
- 本机未登录：`error{code:"unauthorized"}` + `close 4401`，不会去连网关。
- 本机连不上网关：`error{code:"collab_unreachable"}` + `close 1011`。
- 网关 `close 4401`（令牌失效）：本机同时清云登录。
- 网关 `close 4403` 且最后的 `error.code` 是 `removed` / `room_closed` / `not_member`：本机把这张画布的
  `collab.status` 标成 `closed`（画布内容保留）。

### 消息协议（前端 → 本机 → 网关）

与网关 `docs/collab-api.md` 完全一致，这里列前端必须用到的：

客户端 → 网关：

| type | 字段 | 说明 |
| --- | --- | --- |
| `hello` | `since_seq` | 连上 / 重连后补齐；首连 0 |
| `op` | `opId`（自增正整数）、`clientId`（重连不变）、`op`（≤512KB 对象） | 画布改动 |
| `cursor` | `x`、`y` | 光标，30ms 节流（网关侧再节流） |
| `ping` | — | 15 秒一次 |

网关 → 客户端：

| type | 关键字段 | 说明 |
| --- | --- | --- |
| `welcome` | `room`、`self{client_id,user_id,nickname,avatar,role,color}`、`users[]`、`seq`、`snapshot_seq`、`capacity` | 进房第一帧 |
| `hello_ack` | `seq`、`replayed` | 补齐完成 |
| `need_snapshot` | `seq`、`earliest_seq`、`snapshot_seq` | 历史太旧，去拉 HTTP 快照，再 `hello{since_seq: 快照 seq}` |
| `op` | `seq`、`opId`、`from{user_id,clientId}`、`ts`、`op` | 别人的改动 |
| `ack` | `opId`、`seq`、`duplicated` | 自己 op 被接收；未 ack 的重连按原 opId 重发 |
| `cursor` | `user_id`、`client_id`、`x`、`y` | 远端光标 |
| `presence` | `action`(join/leave)、`user`、`users[]`、`online` | 有人进出 |
| `pong` | `ts` | 心跳回包 |
| `error` | `code`、`message` | 见下表 |
| `media_request` | `room_id`、`media_id`、`name`、`size`、`sha256`、`requester_id` | 请求重传素材（持有者重新走 ticket/complete） |

`seq` 口径：房间从 **0** 开始，第一条 op 是 1；快照的 `seq` 就是它包含到的序号。

网关 `error.code`（不断开）：`read_only`、`invalid_op`、`payload_too_large`、`rate_limited`、`bad_message`。

### WS 关闭码

| 关闭码 | 场景 | 关闭前 error.code |
| --- | --- | --- |
| `1008` | 非本机来源（本机代理拒绝） | `host_only` |
| `1011` | 本机连不上网关 | `collab_unreachable` |
| `4401` | 未登录 / 令牌过期（本机或网关） | `unauthorized` |
| `4403` | 非成员 / 房间不存在 / 协作已结束 / 被移出 | `not_member` / `room_not_found` / `room_closed` / `removed` |
| `4408` | 45 秒没收到任何消息（心跳超时） | `timeout` |
| `4409` | 房间已满（10 人在线） | `room_full` |
| `1000` | 正常关闭（前端主动关 / 画布关闭） | — |
| `1006` / 其它 | 网络断开 | — |

> 聊天邀请卡：本机 `POST /api/cloud/friends/{friend_id}/send` 已支持 `kind=collab_invite`，
> 请求可带 `room_id`、`invite_code`、`invite_role`；本机把 `invite_role` 翻成网关认的 `role`。
> 网关目前只落 `room_id` + `role`（`invite_code` 会转发但不下发），聊天卡片请用 `invite-friends` 生成的卡片。

前端文案建议（以**最后一条 error 的 code** 判断，不是关闭码）：

- `removed` → 「你已被移出协作」；
- `room_closed` → 「对方已结束协作」；
- `room_full` → 「房间已满（最多 10 人）」；
- `unauthorized` → 「登录已过期，请重新登录」；
- `host_only` → 「云端协作只在本机可用」；
- 其它（1006/1011/4408）→ 「网络断开，正在重连」。

## 9. 错误码 ↔ HTTP 状态

本机只做映射，不改变网关语义：网关 4xx/5xx 的 `code` 原样保留（常见码翻译成中文 `detail`）。

| HTTP | code | detail（前端可直接显示） |
| --- | --- | --- |
| 400 | `invalid_canvas` / `invalid_room_id` / `invalid_media_id` / `invalid_invite_code` | 参数不合法 |
| 400 | `invalid_user_ids` / `invalid_user_id` | 请选择要邀请的好友 / 好友编号不合法 |
| 400 | `invalid_role` | 权限只能是可编辑或只读 |
| 400 | `invalid_seq` / `invalid_json` / `invalid_expires` | 快照序号 / 格式 / 有效期不合法 |
| 400 | `invalid_content_type` / `invalid_size` / `media_url_invalid` | 素材类型 / 大小 / 地址不合法 |
| 401 | `CLOUD_SESSION_EXPIRED` | 请先登录 NOVAI 账号 / 登录已过期，请重新登录 NOVAI 账号 |
| 403 | `host_only` | 云账号只在本机可用 |
| 403 | `not_member` | 你已不在这个协作房间里 |
| 403 | `not_owner` | 只有房主可以操作 |
| 403 | `read_only` | 你是只读成员，不能修改画布 |
| 403 | `not_friends` | 只能邀请自己的好友 |
| 403 | `media_host_not_allowed` | 只允许同步上游 / 云端素材直链 |
| 404 | `room_not_found` / `invite_not_found` | 协作房间不存在 / 邀请码不存在 |
| 404 | `media_not_found` / `not_found` | 素材不存在或已过期 |
| 409 | `too_many_rooms` | 最多同时开 5 个协作房间，请先结束一个 |
| 409 | `room_closed` | 协作已结束 |
| 409 | `owner_cannot_leave` | 房主不能退出，请结束协作 |
| 409 | `snapshot_seq_stale` | 已有更新的快照，这次上传被忽略 |
| 410 | `invite_expired` / `invite_revoked` | 邀请已过期 / 邀请已撤销 |
| 410 | `room_closed` / `media_expired` | 协作已结束 / 素材已过期 |
| 413 | `payload_too_large` | 文件 / 快照超过上限 |
| 413 | `room_quota_exceeded` | 房间云端素材合计已到上限 |
| 422 | `media_unsupported` | 这个素材本机存不下来（detail 给原因） |
| 429 | `rate_limited` | 操作太频繁，请稍后再试（带 `retry_after`） |
| 502 | `collab_bad_response` / `snapshot_invalid` / `media_download_failed` | 云端响应异常，请重试 |
| 503 | `cloud_unreachable` / `collab_unreachable` | 连不上 NOVAI 云服务，请检查网络后重试 |
| 503 | `storage_unavailable` | 云端存储暂时不可用，请稍后重试 |

网关业务码完整列表见 `_wt-cloud-gw1214/docs/collab-api.md`；本机 `client.COLLAB_CODE_MESSAGES` 是它的中文映射表。

## 10. transport 接入要点（给前端工程师）

1. `ws://` 地址用同源：`location.protocol === 'https:' ? 'wss:' : 'ws:'` + `location.host` + 路径。
   开发环境（vite 5173）需要给 `/api` 代理加 `ws: true`，否则直接连 5173 会 404。
2. 连上后第一帧是网关的 `welcome`，用它拿 `role`（只读就 `sendOp` 直接 return）。
3. `clientId` 自己存本机（重连不变），`opId` 自增不重置；未 ack 的 op 重连后按原 opId 重发。
4. `need_snapshot` → `GET /api/cloud/collab/rooms/{id}/snapshot` → 用返回 `seq` 发 `hello{since_seq: seq}`，
   再用现有三方合并把本地未确认改动合上去。
5. 快照上传：每 30 秒或每 200 条 op 一次，带当前 `seq`；`409 snapshot_seq_stale` 直接忽略。
6. 素材：新增/变化的媒体先 `media/upload` 换 `media_id` 再发 op；收到对端 `media_id` 先 `media/fetch` 落本机，
   节点改用返回的本机 `url`，**先替换再 apply**（否则立刻 404）。生成结果直链走 `media/import`。
7. 不发 token、不读 `cloud_account.json`；本机后端已带 Bearer。
8. 协作结束 / 被移出后，画布保留成普通本地画布；`collab.status` 由本机后端落盘，UI 读画布列表即可。

## 11. 未纳入本次范围 / 已知边界

- 旧入口（局域网协作、协作房间、SharePanels 的 `cn:share`）本次不露出，后端也不动。
- 助手隔离在 transport 层（不走本机后端）；本机代理对快照 / op **不剥任何字段**。
- 云端素材最长留 24 小时、房间 7 天无活动自动结束（网关策略，前端只需处理 `410 room_closed`）。
- 邀请码「纯邀请码好友卡」：网关 `kind=collab_invite` 目前只认 `room_id` + `role`，
  本机 `friends/send` 会转发 `invite_code` 但网关不落库；聊天卡片请用有 `room_id` 的邀请（`invite-friends` 生成）。
