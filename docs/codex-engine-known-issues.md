# Codex 引擎已知问题（交付三-1）

> 基线：feat/codex-assistant。这里只记真实存在的限制，不粉饰。

## 1. 读取隔离：workspace-write 只限制写，不限制读

Codex 的 `workspace-write` 沙箱只约束写入；它仍然可以读整台机器上的文件。
即使授权文件夹已从数据目录挪到系统临时目录（`<tmp>/novai-agent-workspace/<run_id>`），
Codex 仍可能读到 `<NOVAI_DATA_DIR>/API/.env`。

已做的缓解：

- 引擎发布事件前对命令输出 / 工具参数 / 回复做密钥打码（`server/agent_engine/redact.py`）；
- `/v1/responses` 转发上游前，对整个请求体（messages、function_call_output、工具定义与参数）打码；
- `config.toml` 的 `shell_environment_policy` 排除 `NOVAI_*` 与 `*KEY*/*TOKEN*/*SECRET*/*PASSWORD*`，
  命令的 env 里看不到令牌；
- 有 Codex 运行在跑时，`POST /api/agent/tools/{tool}` 要求本机令牌。

**仍未做到**：真正阻止 Codex 读取授权文件夹以外的文件。要彻底隔离需要 OS 级沙箱
（macOS sandbox-exec / Linux landlock / Codex 权限 profile），当前没有实现，属于已知风险。
用户授权文件夹应尽量只放本次任务需要的素材。

## 2. 一个运行一个 app-server 进程

MCP 的 `NOVAI_AGENT_RUN_ID` 等是进程级 env，只有「一个运行一个 app-server 进程」才能保证
run id 不串；代价是每个运行多一次进程启动（约 0.5–1 秒）。
若以后 Codex 支持每 thread 的 MCP env，可改成一个 app-server 服务所有对话。

## 3. Codex 运行不写 NOVAI 线程消息

引擎只持久化「话题 → Codex thread id」用于 thread/resume；NOVAI 线程面板的消息历史仍由
前端/后续交付补齐，刷新页面后 Codex 轮的对话历史可能显示不全。
