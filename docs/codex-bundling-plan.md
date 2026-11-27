# Codex 组件随 NOVAI 分发方案（先给方案，不改 desktop/）

> 本文件只写方案，交付三-2 **不修改 `desktop/`**；实现留待审查后另开任务。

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
  - 落点：`<NOVAI_DATA_DIR>/components/codex/<version>/<platform>/codex(.exe)`，
    与用户数据同根，卸载数据时可一并清掉；不写 Program Files / .app。
- 版本锁：主程序内置 `CODEX_COMPONENT_VERSION = "0.139.0"`（与已知协议/配置字段绑定），
  只在发版时人工 bump；manifest 只用于校验下载，不自动跟最新。
- 校验：下载后必须算 SHA-256 与 manifest 比对；不匹配删除并报错，不执行。
- 完整性：Windows 走 Authenticode/安装包签名；macOS 需在扩展属性/公证范围内（若二进制
  未随包，需 `com.apple.quarantine` 处理与签名策略确认）。

## 3. 需要改 `desktop/` 的地方（本次不改，列出供审查）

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

## 5. 待确认

- 三份二进制的许可证/再分发条款（需法务确认后再随包/下载）。
- macOS 公证与 quarantine 处理方式。
- 更新源容量与断点续传策略。
