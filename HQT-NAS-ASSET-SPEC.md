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
