# Codex 引擎已知问题（交付三-1）

> 基线：feat/codex-assistant。这里只记真实存在的限制，不粉饰。

## 1. 读取隔离：workspace-write 只限制写，不限制读

Codex 的 `workspace-write` 沙箱只约束写入；它仍然可以读整台机器上的文件。
即使授权文件夹已从数据目录挪到系统临时目录（`<tmp>/agent-workspace/<run_id>`），
Codex 仍可能读到 `<NOVAI_DATA_DIR>/API/.env`。

已做的缓解：

- 引擎发布事件前对命令输出 / 工具参数 / 回复做密钥打码（`server/agent_engine/redact.py`）；
- `/v1/responses` 转发上游前，对整个请求体（messages、function_call_output、工具定义与参数）打码；
- `config.toml` 显式写 `[shell_environment_policy]`（inherit=core + exclude
  `NOVAI_*` / `*KEY*` / `*TOKEN*` / `*SECRET*` / `*PASSWORD*`）；
- **实测 Codex 0.139 的 exec 路径会忽略 `shell_environment_policy`**（命令 env 里仍能看到
  app-server 的变量），所以不能只靠它：app-server 进程 env 里不再放任何 `NOVAI_*`。
  - 模型商令牌改为 0600 `config.toml` 的静态 `http_headers.Authorization`（不再用 `env_key`）；
  - MCP 需要的 6 个 `NOVAI_*` 写进每运行的 0600 env 文件（`codex_home/run_env/<run_id>.json`），
    app-server env 只留非 NOVAI 的 `MCP_ENV_FILE`，由 `server/agent_engine/mcp_launcher.py`
    在启动 MCP 时读取注入，运行结束删除；
- 实测命令 env：`/usr/bin/env | grep -i novai` 无匹配（默认沙箱），变量名全部不含 novai；
- 有 Codex 运行在跑时，`POST /api/agent/tools/{tool}` 要求本机令牌。

**仍未做到**：真正阻止 Codex 读取授权文件夹以外的文件。要彻底隔离需要 OS 级沙箱
（macOS sandbox-exec / Linux landlock / Codex 权限 profile），当前没有实现，属于已知风险。
用户授权文件夹应尽量只放本次任务需要的素材。

## 2. 令牌落在 0600 config里

模型商令牌以 `Authorization: Bearer <token>` 写在 `codex_home/config.toml`（0600），
这是为了满足「命令 env 里没有 NOVAI_*」：Codex 的 `env_key` 方案要求令牌在 app-server env，
而 app-server env 会整份继承给命令。令牌不写日志、不进 MCP env 文件之外的文件；但仍属于
「磁盘上有令牌副本」，0600 权限 + 数据目录本身即可读权限是边界。MCP 的 env 文件同样 0600
且会在 `close()` 时删除。

**交付三-2 评审确认：保留 0600 方案，不再改回内存/环境变量方案。**

## 3. 一个运行一个 app-server 进程

MCP 的 `NOVAI_AGENT_RUN_ID` 等是进程级 env，只有「一个运行一个 app-server 进程」才能保证
run id 不串；代价是每个运行多一次进程启动（约 0.5–1 秒）。
若以后 Codex 支持每 thread 的 MCP env，可改成一个 app-server 服务所有对话。

## 4. Codex 运行不写 NOVAI 线程消息

引擎只持久化「话题 → Codex thread id」用于 thread/resume；NOVAI 线程面板的消息历史仍由
前端/后续交付补齐，刷新页面后 Codex 轮的对话历史可能显示不全。
