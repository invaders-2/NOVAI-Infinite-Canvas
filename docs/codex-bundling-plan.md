# Codex 组件随 NOVAI 分发方案

> 三-2 **方案**；三-2 C 已落地「组件按需下载 + 引擎接入 + 桌面只读注入」的代码与测试，
> 并于 2026-11-28 合并到 `feat/codex-assistant`（同时删掉并行实现 `bundle.py`）。
> 详见 §5「实施状态」。仍不随安装包塞二进制、不发布公开源。

## 1. 目标与约束

- 用户安装 NOVAI 后可直接使用 Codex 引擎，不需要自己装 node / npm / codex。
- Windows x64、macOS arm64、macOS x64 三份原生 codex 程序，**锁定版本**（当前验证版本
  `codex-cli 0.139.0`），随应用升级一起升级，不追最新。
- 首次启用 Codex 时**静默下载**，不弹系统对话框；下载失败明确告诉用户（设置页/助手面板文案），
  自动回落内置引擎。
- 不写入用户 `~/.codex`；引擎本身只用 `NOVAI_DATA_DIR/codex_home`。

## 2. 组件形态

- 来源：`@openai/codex` npm 包里的平台原生二进制（`codex-<platform>-<arch>/vendor/<triple>/bin/codex`）。
- 打包时**不要把三份二进制塞进安装包**（体积约 3×）；改为「按需下载组件」：
  - 清单文件：`https://<更新源>/codex/manifest.json`
    ```json
    {
      "version": "0.139.0",
      "files": [
        {"platform": "darwin-arm64", "url": ".../codex-0.139.0-darwin-arm64.tar.gz",
         "sha256": "...", "size": 12345678},
        {"platform": "darwin-x64", ...},
        {"platform": "win32-x64", "url": ".../codex-0.139.0-win32-x64.zip", ...}
      ]
    }
    ```
    `sha256` / `size` 可以省略；如果写了，必须等于主程序里写死的值（二进制口径），
    否则直接按校验失败处理——清单只负责给下载地址，哈希以代码为准。
  - 落点：`<NOVAI_DATA_DIR>/components/codex/<version>/<platform>/codex(.exe)`，
    与用户数据同根，卸载数据时可一并清掉；不写 Program Files / .app。
- 版本锁：主程序内置 `CODEX_COMPONENT_VERSION = "0.139.0"`（与已知协议/配置字段绑定），
  只在发版时人工 bump；manifest 只提供下载地址，不自动跟最新。
- 哈希锁：三个平台的 sha256/size 写死在 `COMPONENT_ARTIFACTS` 里（与版本号放在一起，
  二进制口径）。解压出的 `codex` 二进制按写死值复算 SHA-256 与字节数；不匹配删除
  staging、报错、不执行、不落版本目录。清单里带的 sha256/size 只能用来核对写死值，
  不一致按校验失败处理，绝不拿清单的值当真。
- 下载地址：只允许 https；`http://` 仅限 `127.0.0.1` / `localhost` / `::1`（本地测试与
  自建下载源），`file://` 只留给本机测试。
- 完整性：Windows 走 Authenticode/安装包签名；macOS 需在扩展属性/公证范围内（若二进制
  未随包，需 `com.apple.quarantine` 处理与签名策略确认）。

## 3. `desktop/` 侧改动（三-2 C 只做只读注入）

> 现状：第 1 条已实现（`desktop/codex-component.js` + `main.js` 读 `active.json` 注入
> `NOVAI_CODEX_BIN`），2~6 条仍未接。

1. **启动时探测**：`desktop/main.js` 启动后端前计算 `codexBin` 候选路径（组件目录），
   通过环境变量 `NOVAI_CODEX_BIN` 传给 `python main.py`（引擎已有 `NOVAI_CODEX_BIN` 入口）。
2. **静默下载**：复用现有更新下载器（`update-*/`）新增 `ensureCodexComponent()`：
   - 首次需要 Codex 时（用户切到 Codex 或首次跑）后台下载，进度写 `novai:codex-stage` 事件
     （不弹窗）；
   - 失败只发中文错误到设置页/助手面板，引擎自动回落 legacy（已有 `engine_fallback`）。
3. **升级联动**：应用升级后检查组件版本是否等于 `CODEX_COMPONENT_VERSION`，不等则后台替换；
   旧的版本目录清理。
4. **安装/卸载**：NSIS / electron-builder 的额外资源不包含组件；卸载数据时可选删除
   `components/codex`。
5. **代理/镜像**：下载走现有更新源/代理设置，避免国内直连失败；失败时提示「切回内置引擎」。
6. **测试**：单元测试 manifest 解析、校验失败拒绝执行、平台选择；打包验收三平台各跑
   `codex app-server` 握手 + 一轮假工具。

## 4. 运行时行为（与引擎对齐）

- 找不到组件 / 下载中：`/api/agent/run` 自动 legacy，并写 `engine_fallback{reason:"codex_not_found"}`。
- 组件路径通过 `NOVAI_CODEX_BIN` 注入；测试/开发仍可用 `NOVAI_AGENT_CODEX_CMD` 指向 fake app-server。
- 组件与引擎版本不匹配时，引擎握手失败同样回落 legacy，不阻塞用户。

## 5. 实施状态（三-2 C，含与并行 `bundle.py` 的合并）

> 目标分支上原有一份并行实现 `server/agent_engine/bundle.py`（提交 44a5a588：只下载裸二进制、
> 没有被 config/manager 引用，只有自己的测试）。2026-11-28 集成统一到 `component.py`，
> 删除 bundle.py 及其测试，并把它的两项能力并进来，见 5.3「合并说明」。

### 5.1 已实现（代码 + 测试）

| 位置 | 内容 |
| --- | --- |
| `server/agent_engine/component.py` | 版本锁 `CODEX_COMPONENT_VERSION = "0.139.0"`；三平台 sha256/size 写死在 `COMPONENT_ARTIFACTS`；平台映射 `current_platform()`（darwin-arm64 / darwin-x64 / win32-x64）；清单解析（只给 address，sha/size 只能核对写死值）；https / 本机 http 地址规则；流式下载 + 解压后按写死值校验二进制；tar.gz/zip 解压（只取 codex 可执行文件）；原子落盘；active.json；`resolve_codex_bin(data_root)`；CLI |
| `server/agent_engine/config.py` | `resolve_codex_bin(env, data_root)` 顺序改为 `NOVAI_AGENT_CODEX_CMD > NOVAI_CODEX_BIN > 组件 > PATH > 常见路径`；`codex_argv(env, data_root)` 透传数据目录 |
| `server/agent_engine/manager.py` | 新增 `codex_argv()`（把注入的 `data_root` 传给 config），`codex_binary()` / `availability()` 都走它 |
| `server/routes/agent_engine.py` | `/api/agent/engine/status` 的 `--version` 探测改走 `engine_manager.codex_argv()`，版本号取自组件真实二进制 |
| `desktop/codex-component.js` | 桌面壳只读：平台映射 / 落点路径 / 清单解析 / `resolveInstalledBin()`（版本、平台、大小、路径穿越、可执行位） |
| `desktop/main.js` | 启动后端前：`active.json` 校验通过才注入 `NOVAI_CODEX_BIN`（原本有该变量则不覆盖）；失败只写日志，不影响启动 |
| `desktop/package.json` | `files` 增加 `codex-component.js`（打包必需）、新增 `test:codex` 脚本 |
| `server/agent_engine/components/LICENSE`、`NOTICE` | Apache-2.0 原文与上游 NOTICE 资产；安装时复制成组件目录的 `LICENSE.txt`，NOTICE 追加版本/来源/签名等安装信息 |
| `tests/test_agent_engine_component.py` | 43 例：平台映射、三平台写死哈希常量断言、清单校验（sha/size 必须与写死值一致、可省略）、本机 http 规则、tar.gz/zip 安装、复用、坏 sha/坏 size、篡改归档拒绝且不执行、平台缺失、路径穿越、绝对路径、符号链接、只取 codex、损坏重装、404、清单缺失/版本不符、env > 组件 > PATH、macOS 签名（默认记录 / require 拦截）、CLI |
| `desktop/__tests__/test_codex_component.js` | 8 例：平台、落点、清单、注入校验、穿越、url 规则、写死哈希与 Python 一致、JS/Python 版本号一致性 |

落点与状态：

```
<NOVAI_DATA_DIR>/components/codex/
├── active.json                     # {version, platform, bin, sha256, size, archive_sha256, source, installed_at, signature}
└── <version>/<platform>/
    ├── codex(.exe)                 # 0755
    ├── LICENSE.txt                  # 仓库里 Apache-2.0 原文优先；打包缺资产时用压缩包里的许可证
    └── NOTICE.txt                   # 上游 NOTICE + 版本/平台/来源/sha256/安装时间/签名结果
```

用法：

```bash
# 安装/复用（清单地址也可用 NOVAI_CODEX_COMPONENT_MANIFEST 指定）
python -m server.agent_engine.component --manifest https://<更新源>/codex/manifest.json \
    --data-dir "$NOVAI_DATA_DIR"

# 只看本机状态（不联网）
python -m server.agent_engine.component --status --data-dir "$NOVAI_DATA_DIR"

# 要求 macOS 签名（默认只记录不拦截；签名失败则拒绝安装）
python -m server.agent_engine.component --manifest ... --require-signature
```

判定口径：

- 复用：`active.json` 的 version 等于锁定版本、platform 等于本机、bin 在根目录内、文件存在且
  sha256/size 与记录一致 → 直接复用，不下载、不请求清单。
- 下载：只下载一次到 `components/codex/.download-*`；size 或 sha256 不符**删文件并报错**，
  不执行、不落版本目录。
- 解压：只取 codex 可执行文件（许可证顺带）；所有成员名先查绝对路径 / `..` / 盘符，
  再拒绝符号链接、硬链接和设备文件。
- 失败：`ensure_component` 返回 `{ok:false, code, detail}`（可读中文），引擎找不到程序时照旧
  `engine_fallback{reason:"codex_not_found"}` 回落内置循环；不阻塞用户。
- 不执行：组件模块只返回路径，从不启动下载到的程序；`~/.codex` 依旧不读不写。
- 签名：macOS 上 `codesign --verify --deep --strict` 结果写进 `active.json.signature` 与
  `NOTICE.txt`；默认只记录（`require_signature=False`），CLI 加 `--require-signature` 才在
  签名无效时删 staging、报 `signature_invalid`。强制重装失败不会破坏已装好的旧组件。

### 5.2 macOS 签名检查（本机实测，2026-11-28）

npm 包 `@openai/codex@0.139.0` 里的 darwin-arm64 二进制：

```
文件: .../@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex
类型: Mach-O 64-bit executable arm64   大小: 212170720
sha256: c6ede9ef9b672ef5a99384e507bec5476cbb60934c03f19cbd0355d9fdd83915
```

`codesign -dv --verbose=2`：

```
Identifier=codex
Format=Mach-O thin (arm64)
CodeDirectory v=20500 size=1644945 flags=0x10000(runtime) hashes=51394+7 location=embedded
Authority=Developer ID Application: OpenAI OpCo, LLC (2DC432GLL2)
Authority=Developer ID Certification Authority
Authority=Apple Root CA
Timestamp=Jun 10, 2026 at 03:50:29
TeamIdentifier=2DC432GLL2
Runtime Version=15.5.0
```

结论：

- **有签名**：Developer ID Application（OpenAI OpCo, LLC，Team ID `2DC432GLL2`），
  hardened runtime 开启（`flags=0x10000(runtime)`），带时间戳；**未做公证判断**——CLI 不需要
  stapled notarization 也能跑。
- `codesign --verify --deep --strict`：通过（`valid on disk` + `satisfies its Designated Requirement`）。
- `spctl -a -vv -t exec`：`rejected (the code is valid but does not seem to be an app)`，
  这是正常现象（spctl 只对 .app/安装包做 Gatekeeper 策略判断），**不代表被拦**：真机执行
  `codex --version` 成功输出 `codex-cli 0.139.0`。
- **解压不破坏签名**：把该二进制打成 tar.gz → 本机 HTTP 服务 → `component.ensure_component`
  下载解压后，sha256 与原文件一致（`c6ede9ef...`），`codesign --verify --deep --strict` 仍通过，
  `--version` 正常。
- **没有 `com.apple.quarantine`**：只有 `com.apple.provenance`（macOS 14+ 自动打）。
  我们的下载是进程自己写文件（不是浏览器/下载器），不会加 quarantine 扩展属性，
  因此 Gatekeeper 的首次运行拦截不会触发。若将来改用外部下载器/浏览器拉归档，需要额外
  `xattr -d com.apple.quarantine`。

复现命令：

```bash
codesign -dv --verbose=2 <codex>
codesign --verify --deep --strict --verbose=2 <codex>
spctl -a -vv -t exec <codex>
xattr -l <codex>
```

同法实测的另两份二进制（2026-11-28，本机 `npm pack @openai/codex@0.139.0-<平台>`）：

```
darwin-x64  vendor/x86_64-apple-darwin/bin/codex         238873392 字节
            sha256 185ba5d0277e8b10f1af4d8cf26f0ee2c34df16318351755a592c2410b12ab26
win32-x64   vendor/x86_64-pc-windows-msvc/bin/codex.exe  278610224 字节
            sha256 77a84f8078400467ade4301d827b8bcea2d29b6838c9cd162bf3573b7ef97e10
```

三份值都已写死进 `COMPONENT_ARTIFACTS`（见 §2 哈希锁）；获取命令与原始输出见
`docs/交付三-2-C补丁-1128.md`。

### 5.3 合并说明：为什么删掉 `bundle.py`

`server/agent_engine/bundle.py`（44a5a588）与 `component.py` 是同一件事的两份实现。合并时选
`component.py` 作为唯一实现，理由：

| 能力 | bundle.py | component.py（保留） |
| --- | --- | --- |
| 清单解析 / 版本锁 / sha256 + size 校验 | 有 | 有（另有 size 上限、平台白名单、重复平台检测） |
| 下载 | 裸二进制单文件 | tar.gz / zip 归档 + 流式下载 + 提前 Content-Length 校验 |
| 解压与路径穿越防护 | 无（不解压） | 有：只取 codex 可执行文件，成员名查绝对路径/`..`/盘符，拒符号链接、硬链接、设备文件 |
| 落盘 | 原子替换文件 | staging 目录 + 原子 rename + chmod 0755 |
| 组件状态 | 无（只按路径猜） | `active.json`（版本/平台/相对路径/sha256/size/签名），桌面壳只读它 |
| 引擎接入 | 未接入（config/manager 均未引用） | 已接入 `NOVAI_AGENT_CODEX_CMD > NOVAI_CODEX_BIN > 组件 > PATH` |
| macOS 签名 | `verify_macos_signature()` | 已移植为 `macos_signature_report()`（默认记录，`require_signature` 拦截） |
| Apache LICENSE/NOTICE | `server/agent_engine/components/` | 保留同一份资产，安装时复制进组件目录 |
| 平台 | 4（含 linux-x64 / win32-arm64） | 3（交付锁定的 darwin-arm64 / darwin-x64 / win32-x64） |

- 删除：`server/agent_engine/bundle.py`、`tests/test_agent_engine_bundle.py`（等价覆盖已并入
  `tests/test_agent_engine_component.py`，且从 28 例扩到 32 例）。
- 保留：`server/agent_engine/components/LICENSE`（Apache-2.0 全文）与 `NOTICE`（上游归属），
  NOTICE 里的许可证路径改成同目录的 `LICENSE.txt`。
- 未保留：linux-x64 / win32-arm64（不在交付三平台范围；将来要加只是扩
  `SUPPORTED_PLATFORMS` 与解压后的二进制名映射）。

### 5.4 尚未接入（明确未做）

1. **下载触发与进度**：Python 引擎**不会**在请求路径里联网下载；桌面壳也不主动下载。
   需要「首次用到 Codex 时后台下载 + `novai:codex-stage` 进度事件」时，由后续任务接
   `component.ensure_component`（或 CLI），并决定清单托管源（当前不允许公开源，因此没有
   内置 manifest 地址，`NOVAI_CODEX_COMPONENT_MANIFEST` 未设置时报表
   `manifest_missing`）。
2. **升级联动**：应用升级后替换组件版本、清理旧版本目录（`components/codex/<旧版本>`）
   未做；当前只会在版本不符时重新安装，旧目录留着。
3. **安装/卸载联动**：卸载时删 `components/codex` 未接。
4. **Windows Authenticode / 公证**：未在三平台实测；本交付只在本机 macOS arm64 验证了签名。
5. **断点续传 / 镜像 / 代理**：下载走 urllib 默认行为（跟随系统代理），未做断点续传与多源。
6. **CI**：`tests/test_agent_engine_component.py` 未加入 `.github/workflows`（本次只保证本机
   pytest 通过；`tests/run-all.js` 只跑 node 测试，不受影响）。

### 5.5 待确认（原 `bundle.py` 交付遗留）

- 三份二进制的许可证/再分发条款（需法务确认后再随包/下载）。
- macOS 公证与 quarantine 处理方式（当前实测无 `com.apple.quarantine`；未做 notarization）。
- 更新源容量与断点续传策略。
