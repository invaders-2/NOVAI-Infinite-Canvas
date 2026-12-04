# HQT 定制版 · 网盘素材源（NAS Asset Source）技术规格

状态：已定稿，可执行
基线：分支 `feat/hqt-customization`，基于 2.0.14（`f725fe7e`）
工作目录：`/Users/wepingli/Desktop/NOVAI-Infinite-Canvas-main/hqt定制版`

## 1. 目标

在无限画布内新增一个"网盘"素材源，用户可直接浏览、检索、把网盘里的图/视频拖进画布；助手（Agent）也能自己从网盘取素材。只读调取与回传写盘都要支持。

- 浏览根（素材源根）：`/电商云盘/视觉部/---视觉部内部AI---/素材`
- **搜索范围（2026-12-04 用户定）：`电商云盘`（全部）+ `外包共享网盘`（全部）** —— 只读；写操作仍只允许落在素材源根内
- **浏览范围（2026-12-04 用户追加）：搜索结果里的文件夹必须能点进去**，因此只读浏览放开到两个搜索根；写操作（上传/建目录/入库）仍只认素材源根，删除/改名/移动一律没有
- 设备：Synology RS2423+，DSM 7.4.1，内网 `https://10.25.128.253:5001`
- 该目录当前为空，由业务往里放素材；子目录由用户在网盘侧自行组织

## 2. 两种进画布方式（都要做）

| 模式 | 行为 | 存储 |
|---|---|---|
| 引用（默认） | 画布只记 `nas_path`；网格走缩略图；用到原图时后端按需取 | 不占画布空间 |
| 复制入库 | 后端把原图下载并写入画布本地素材库（复用现有 assets 逻辑） | 占空间，可配额 |

约定：单张相机原图约 25MB（7008×4672），**禁止**在列表/网格里直接加载原图。

## 3. 群晖接口事实（已实测，勿再假设）

- 入口：`GET/POST https://10.25.128.253:5001/webapi/entry.cgi`
- 登录：`api=SYNO.API.Auth&version=6&method=login&account&passwd&session=webui&format=sid` → 返回 `sid`
- 列目录：`SYNO.FileStation.List&version=2&method=list&folder_path&offset&limit&additional=["size","type","mtime","real_path"]`
- 下载原文：`SYNO.FileStation.Download&version=2&method=download&path&mode=download`（实测 29MB/s）
- 上传：`SYNO.FileStation.Upload&version=2&method=upload`（multipart，`path`=目标目录，`create_parents=true`，**`overwrite` 固定 `rename`（重名自动加后缀，永不覆盖）**，文件字段名 `file`）
- 建目录：`SYNO.FileStation.CreateFolder&version=2&method=create`（`folder_path` + `name[]`，`force_parent=true`）
- 搜索：`SYNO.FileStation.Search`（异步，先起 task 再取结果，较慢，仅作兜底）
- **缩略图接口不可用**：`SYNO.FileStation.Thumb` 实测返回 404/错误页，缩略图必须后端自己生成
- TLS 为自签证书，客户端需跳过校验（仅内网）

## 4. 后端模块（新增，尽量不动老代码）

```
server/nas/__init__.py
server/nas/config.py   # 全部来自环境变量，含默认值
server/nas/client.py   # SynologyClient
server/nas/thumbs.py   # 缩略图生成 + 磁盘缓存
server/nas/index.py    # SQLite 索引 + 增量扫描
```

`server/nas/config.py`（环境变量优先，缺省值见右）：
```
NAS_ENABLED=false              # 总开关，默认关；hqt 发行版置 true
NAS_BASE_URL=https://10.25.128.253:5001
NAS_ACCOUNT / NAS_PASSWD       # 必填，且绝不入库；本地放 ~/.hqt-nas.env
NAS_ROOT=/电商云盘/视觉部/---视觉部内部AI---/素材
NAS_ALLOW_WRITE=true
NAS_CACHE_DIR=<repo>/.nas-cache        # 缩略图 + 索引，加进 .gitignore
NAS_THUMB_MAX_MB=512                   # 缓存上限，LRU 淘汰
NAS_CONCURRENCY=4                      # 单账号并发上限
```

`SynologyClient` 至少要提供（签名自行细化，但语义固定）：
```python
login() -> None                      # 幂等；sid 过期（error 119）自动重登一次
list_dir(path, offset=0, limit=200, sort="name") -> {entries:[...], total:int}
stat(path) -> {name, path, isdir, size, mtime, type}
open_stream(path) -> 可迭代/文件对象  # 用于后端流式转发原图
upload(dir_path, filename, fileobj) -> {ok, path}   # 永远 rename，不接受 overwrite 参数
create_folder(parent_path, name) -> {ok, path}
search(keyword, path=None, limit=500) -> [entries]
```

**能力边界（用户硬要求，2026-12-03）**：这个对接只允许「取素材 / 存素材 / 建文件夹」三件事。
**禁止**封装或调用删除、改名、移动、覆盖、改权限：不得出现 `SYNO.FileStation.Delete` / `Rename` / `CopyMove` / `SetPermission`，上传一律 `overwrite=rename`。代码里也不要留"暂时没用"的删除工具函数。
统一错误：网盘不可达/鉴权失败/路径不存在要抛可识别异常，路由层映射成 502/401/404，前端给中文提示，不许把 sid 或密码写进日志。

`thumbs.py`：`get_thumb(path, size="sm"|"md") -> (本地文件路径, mime)`；图片用 Pillow，视频用 ffmpeg 抽首帧；缓存键 = path 的 sha1 + size + mtime；超上限按 LRU 删。

`index.py`：SQLite 表 `entries(path PK, parent, name, ext, size, mtime, isdir)`；提供 `scan(root, incremental=True)` 与 `query(keyword, limit)`；扫描要有并发上限和增量（比对 mtime），不得在请求线程里全量扫。

## 5. HTTP 接口（挂在现有 FastAPI，路径前缀 `/api/nas`）

鉴权复用现有登录态；所有 path 参数必须规范化后校验**是 NAS_ROOT 的子路径**，`../` 穿越一律 400。

```
GET  /api/nas/status            -> {enabled, root, reachable, writable}
GET  /api/nas/browse?path=&offset=0&limit=100&sort=name|mtime
     -> {path, parent, crumbs:[{name,path}], total,
         entries:[{name, path, isdir, size, mtime, type, thumb_url}]}
     目录项 thumb_url 为 null；文件项 thumb_url = /api/nas/thumb?p=<urlencoded path>&s=sm
GET  /api/nas/thumb?p=&s=sm|md  -> image/jpeg，带 ETag 与长缓存
GET  /api/nas/file?p=           -> 原文流式（Content-Type 按扩展名，支持 Range 更好）
POST /api/nas/upload            -> multipart(dir, files[])，写盘成功返回落盘路径；重名自动改名，绝不覆盖
POST /api/nas/mkdir             -> JSON {path}，在指定目录下建子文件夹
POST /api/nas/import            -> JSON {path, library_id?, category_id?}，复制进画布素材库
GET  /api/nas/search?q=&limit=&offset=  -> {entries:[...], total, source}
     条目在 browse.entries 基础上增加：share（电商云盘 / 外包共享网盘）、rel（相对该共享盘的路径）、
     dir（所在目录的 rel 路径）。结果必须能看清“哪个盘 + 哪一层目录”，否则同名文件无法区分。
     搜索只读跨两个共享盘；browse 仍只从素材源根出发。
```

## 6. 前端（Vue，`web/src/pages/assets/`）

在素材页新增一个"网盘"来源，与现有素材并列：

- 左侧目录树（懒加载，只展开当前层），右侧缩略图墙（虚拟滚动或分页，每页 100）
- 顶部面包屑 + 搜索框；支持多选
- 拖拽进画布 = 引用模式（节点带 `source: "nas"`、`nasPath`、`thumbUrl`）
- 每张卡片右键/悬浮菜单含"固定到画布（复制入库）"
- 右上角"上传到此目录"（可写开启时显示），带进度
- 空目录、网盘离线、无权限三种状态要有明确中文提示，不许白屏

## 7. 助手工具

在现有 Agent 工具层新增（命名与注册方式沿用现有约定）：
```
nas_list(path)                  # 列目录
nas_search(keyword)             # 检索索引
nas_fetch(path, name?)          # 下载到本次 run 的 uploads 目录，返回本地路径
nas_upload(local_path, dir?)    # 可写时回传网盘
```
说明文字要让模型知道：返回的是本地文件路径，可直接用于后续生图/生视频。

## 8. 硬约束

- 只在本工作区（`hqt定制版`）改，不动 `NOVAI-wt`、`NOVAI-v16`
- **不碰 3000 端口**（那是正式安装版后端）：一切验证用独立端口 + 独立数据目录，例 `NOVAI_PORT=3931 NOVAI_DATA_DIR=/tmp/novai-hqt python main.py`；不 kill / 不重启别人的进程
- 预览与截图一律后台跑、不弹窗、不抢前台；用无头浏览器 + CDP，日志写 /tmp
- **只 commit，不 push**：收尾时把条目按格式写进 `docs/待推送清单.md`（改动文件、验收命令与真实输出、发版文案建议），状态写「已改完，未推送」
- 不执行 checkout / stash / reset 等会改变分支状态的操作；不碰别人的未提交改动
- 账号密码只从环境变量/本地 env 文件读（默认 `~/.hqt-nas.env`），绝不写进仓库、日志、报错信息
- 列表请求不允许同步递归扫盘；单请求最长 30s
- 索引扫描范围 = 搜索范围（两个共享盘），排除 `#recycle`、`@eaDir`、以 `.` 开头的隐藏项；扫描必须有并发上限（默认 4）、可中断续扫、有进度（已扫目录数/文件数），不许把群晖打满
- 搜索命中项的缩略图与原图读取也要放行（否则搜到了点不开）；写操作仍然只认素材源根
- 上传测试只允许写 `素材/_smoke/`；代码侧不提供删除能力，清理由人工在群晖上做
- **能力边界：只有读、上传、建文件夹。没有删除、没有改名、没有移动、没有覆盖**（见第 4 节）
- 前端遵守 `web/` 现有风格与 `AGENTS.md` 的设计硬规则（不画 1px 描边/发丝线，容器默认磨砂玻璃底，图标保持线性），4 空格缩进

## 9. 验收

1. `/api/nas/status` 返回 reachable=true
2. browse 能列出 `素材`（空）与 `优秀案例工作流`（约 370 条）且响应 < 1.5s
3. 缩略图对一张真实 JPG 返回 200 且 < 40KB
4. 原图流式下载可用，日志里不出现密码/sid
5. 前端能看到目录树和缩略图墙，拖一张进画布生成引用节点并可正常显示
6. 助手工具能搜到并 fetch 一张图，落到 run uploads 目录
7. 上传到 `素材/_smoke/` 成功，清理后目录恢复为空

## 10. 用户自建存储源（2026-12-04 用户确认：素材库加"网盘设置"弹窗）

### 目标
把网盘从"环境变量写死的一套配置"改成**用户自己在素材库里添加的存储源**：地址、账号、密码、根目录都由用户填；不限群晖，标准 WebDAV 即可接入其它网盘/NAS。

### 打底约定（已与用户确认）
- 每个登录用户添加自己的源，**互相不可见**（按 owner 隔离）
- 默认最多 3 个源（\`NAS_MAX_SOURCES\` 可调）
- 协议先做两种：\`webdav\`（通用）与 \`dsm\`（群晖私有，体验更好）
- 密码**加密存服务端**、接口永不回显、删除源时连带删凭证与索引
- 公司那台群晖作为**内置源**（所有人默认可见、只读不可删），地址/账号来自服务器环境配置
- 仍不许删除/改名/移动/覆盖；写操作受源自身权限与 \`NAS_ALLOW_WRITE\` 双重约束

### 数据模型
\`server/nas/sources.py\`，SQLite 表 \`sources\`：
\`\`\`
id TEXT PK            # src_xxx
owner_id INTEGER|null # null = 内置源
name TEXT             # 用户起的名字
kind TEXT             # webdav | dsm
base_url TEXT         # https://host:port
root TEXT             # 根目录（可为 / 或 /电商云盘/视觉部/...）
username TEXT
secret BLOB           # 加密后的密码/令牌，永不外传
options TEXT          # json: verify_tls, timeout, ...
created_at / updated_at
\`\`\`
- 加密：\`server/nas/crypto.py\`，密钥文件放数据目录（\`\`.nas-key\`，权限 600，首次自动生成）；用 AES-GCM（\`cryptography\` 已在依赖则直接用，否则加到 requirements）
- 接口返回体永远不含 \`secret\`，只回 \`has_secret: true\`

### 提供方抽象
\`server/nas/providers/\`：\`base.py\` 定义接口，\`dsm.py\` 包装现有 \`SynologyClient\`，\`webdav.py\` 用 requests 实现：
\`\`\`python
list_dir(path, offset=0, limit=200) -> {entries:[{name,path,isdir,size,mtime,type}], total}
stat(path) -> entry
open_stream(path, start=None, end=None) -> (bytes 迭代器, mime, size, supports_range)
put(dir_path, filename, data) -> {ok, path, name}   # 重名自动改名，绝不覆盖
mkdir(parent, name) -> {ok, path}
test() -> {ok, folders:int, message:str}
\`\`\`
WebDAV：\`PROPFIND\`(Depth:1) 列目录、\`GET\` 读、\`PUT\` 写、\`MKCOL\` 建目录；XML 解析要兼容 \`D:/d:\` 两种命名空间；分页靠 offset/limit 在客户端切。

### 接口
\`\`\`
GET    /api/nas/sources                 -> {sources:[{id,name,kind,base_url,root,username,builtin,has_secret,status}], max}
POST   /api/nas/sources                 -> 新增（body 含 secret）
PUT    /api/nas/sources/{id}            -> 编辑（secret 为空表示不改）
DELETE /api/nas/sources/{id}            -> 删除（内置源禁止）
POST   /api/nas/sources/{id}/test       -> {ok, folders, message}
\`\`\`
现有 browse/thumb/file/upload/mkdir/import/search/status 全部接受 \`source=<id>\`，缺省用内置源。

### 索引
索引表加 \`source_id\`，按源隔离；搜索限定在用户可访问的源。内置源继续按 \`NAS_SEARCH_ROOTS\`；用户自建源默认只索引它自己的 \`root\`。

### SSRF 与证书
- 拒绝 \`file://\`、\`gopher://\` 等非 http(s) 协议；默认拒绝 \`127.0.0.0/8\`、\`::1\`、\`169.254.169.254\` 等元数据/环回地址（\`NAS_BLOCK_LOOPBACK=true\`），内网私有段允许（必须，否则连不上公司 NAS）
- \`verify_tls\` 默认 true；自签证书需用户显式关闭，前端给红字风险提示
- 连接超时与并发上限复用现有 \`NAS_CONCURRENCY\`

### 前端（素材库）
- 左侧"来源"里"网盘"行右侧加齿轮 → 打开「网盘设置」弹窗
- 弹窗内：已添加源列表（名称/地址/状态点，内置源标"内置"且不可删）、添加/编辑表单（名称、类型、地址、账号、密码、根目录、跳过证书校验）、「测试连接」按钮（成功显示发现的目录数，失败给具体原因）
- 保存后网盘来源立即切到该源；切换源后浏览/搜索/上传都作用于该源
- 密码保存后显示为圆点，编辑时留空表示不修改

## 11. 个人账号登录网盘（2026-12-04 用户确认）

用户决定：**同事各用自己的网盘账号密码登录**，不走共享账号。\`AI\` 那个账号只是测试用。

### 约定
- 每个人在「网盘设置」里加自己的源，用自己的账号；只看得到自己的源
- 权限天然跟随该账号在网盘里的实际权限，本系统不再维护"谁能看哪个目录"的权限表
- 内置共享源（\`AI\`）降级为**可关闭的公共只读库**：\`NAS_BUILTIN_ENABLED\`（默认 true），关掉后列表里不再出现；打开时标"公共素材库 · 只读"

### 二步验证
- 群晖开了 2FA 时账号密码登录会失败，必须用**应用专用密码**（DSM → 个人设置 → 安全性 → 应用专用密码）
- 设置弹窗里必须有这段引导文案；连接失败返回 401 时要提示"如果开启了二步验证，请使用应用专用密码"

### 密码保存开关
- 源新增字段 \`store_secret\`（bool，默认 true）
- true：密码 AES-GCM 落库，打开即可用
- false：**不落库**；使用该源前需要"解锁"——\`POST /api/nas/sources/{id}/unlock {secret}\`，凭证只放**进程内存**、按用户会话保存，TTL 12 小时或登出即失效
- 未解锁时该源状态为 \`locked: true\`，浏览/上传返回 401，前端弹出解锁输入框（一次输入，可继续用）

## 12. 网盘登录/退出、建文件夹、右键复制粘贴（2026-12-04 用户追加）

### 1. 登录 / 退出网盘
- `POST /api/nas/sources/{id}/lock`：清除该源在**服务端内存**里的会话凭证（不删源、不删密码）；之后该源为 `locked: true`，需要重新输入密码
- 前端：源列表/浏览区提供「退出网盘」（= lock）与「重新登录」（= unlock 弹密码）
- 「删除源」仍单独存在（真正删掉配置与索引），二次确认
- 注意：`store_secret=true` 的源 lock 后仍可从库里解密恢复？**不**——lock 只清会话缓存，下次使用自动用库里的密码重登；「退出网盘」的语义是**清会话并停止复用**，界面上表现为需要手动点「重新登录」

### 2. 素材库建网盘文件夹
- 素材页与画布抽屉都要有「新建文件夹」，走 `POST /api/nas/mkdir`，只在可写目录可用

### 3. 右键菜单：复制 / 粘贴（本期做）
- 选中条目「复制」→ 前端记住源路径（本地剪贴板）
- 进入目标目录「粘贴」→ `POST /api/nas/copy {from, to_dir}`，后端用 `SYNO.FileStation.CopyMove` 复制，**目标同名自动改名，绝不覆盖**
- 复制属于"新增文件"，不修改/不覆盖已有内容

### 4. 右键菜单：删除（**待用户定策略，默认关闭**）
- 用户要求右键删除，但与此前"绝对不能删"的红线冲突，需先确认策略
- 若开启：只允许删素材根内、删除=移入群晖回收站（`#recycle`，可恢复）、二次确认、记审计日志；环境开关 `NAS_ALLOW_DELETE` 默认 false


## 13. 删除（仅限"自己上传的"）—— 2026-12-04 用户拍板

### 规则
- **只能删除自己上传的文件**；别人上传的一律不可删（前端不给入口，后端 403）
- 删除 = **移入群晖回收站 `#recycle`**，不做永久删除；回收站保留期由 DSM 侧配置
- 二次确认 + 审计日志（谁、什么时候、删了哪个路径）
- 需要群晖账号对该目录有删除权限（否则 403，提示"账号在该目录没有删除权限"）

### 上传台账（关键）
NAS 文件本身没有"谁传的"元信息，必须自己记：
- 新表 `uploads(source_id, path, owner_id, size, mtime, sha1, created_at, deleted_at)`
- 写入时机：`/api/nas/upload`、`/api/nas/copy`（复制出的新文件算复制者"上传"）、`/api/nas/import` 不算（那只是本地复制）
- 删除校验三件套：台账里有该 (source_id, path) + owner 是当前用户 + 文件 `size` 与 `mtime` 与台账一致（防止同路径被换过文件）
- 历史上没有台账的文件：任何人不显示删除入口（安全优先）

### 接口
- `GET browse/search` 每条加 `can_delete: bool`（后端按台账+当前用户判定，前端只认这个字段）
- `POST /api/nas/delete {source, paths:[...]}` → 逐条校验，返回 `{ok, deleted:[], skipped:[{path, reason}]}`
- 环境开关 `NAS_ALLOW_DELETE`（默认 true；设 false 可整体关闭删除）

### 能力边界更新
- 允许：读、上传、建文件夹、复制、**删除自己上传的（进回收站）**
- 仍然不允许：改名、移动、覆盖、删除别人上传的
