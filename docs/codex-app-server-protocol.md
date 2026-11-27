# Codex app-server 协议（codex-cli 0.139.0）

> 本文锁定本机 **codex-cli 0.139.0** 的 app-server 协议，作为 NOVAI 接入 Codex 助手的依据。
> 证据标记：**[T]** = 本机实测；**[S]** = 来自生成的 JSON Schema / TS 绑定；**[V]** = 接入时必须再验证。
> 协议产物：/tmp/codex-proto（3.2M，含 v1/、v2/ 与合并 schema）、/tmp/codex-ts（含 ClientRequest.ts、ServerNotification.ts、ServerRequest.ts 与 v1/、v2/）。
> 实测脚本：/tmp/probe_appserver2.py、/tmp/probe_appserver3.py（隔离 CODEX_HOME，不碰用户配置）。

## 1. 版本与来源

- 本机版本：**codex --version** → **codex-cli 0.139.0** [T]
- 生成 JSON Schema：
  ~~~
  codex app-server generate-json-schema --out /tmp/codex-proto
  ~~~
- 生成 TS 绑定：
  ~~~
  codex app-server generate-ts --out /tmp/codex-ts
  ~~~
- 两个生成命令都支持 **--experimental**（包含实验方法与字段）。是否带该参数会影响产物；本文引用的计数以 /tmp/codex-proto 当前产物为准：
  - ClientRequest.json：**83** 个客户端请求
  - ServerRequest.json：**10** 个服务端请求
  - ServerNotification.json：**65** 个服务端通知
  - 合并 schema：/tmp/codex-proto/codex_app_server_protocol.schemas.json（519,309 B）
  - v2 schema：/tmp/codex-proto/codex_app_server_protocol.v2.schemas.json（433,467 B）
- 启动方式：**codex app-server**。默认 **stdio://**；也支持 **--listen unix://PATH**、**unix://**、**ws://IP:PORT**、**off**（见 **codex app-server --help**）。本文只锁定 stdio。
- 不要按旧版本文档硬编码：方法/字段以 /tmp/codex-proto 为准，接入前用同一版本重新生成并 diff。

## 2. 传输与握手

### 2.1 信封

stdio 传输是 **一行一条 JSON-RPC 2.0**，UTF-8，无 Content-Length 头。stderr 是服务端日志，不是协议数据，不要混读。

请求：
~~~json
{"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "novai", "version": "0.1.0"}}}
~~~

成功响应：
~~~json
{"id": 1, "result": {"userAgent": "...", "codexHome": "/path", "platformFamily": "unix", "platformOs": "macos"}}
~~~

失败响应：
~~~json
{"id": 1, "error": {"code": -32600, "message": "no rollout found for thread id ..."}}
~~~

通知（无 id、不需响应）：
~~~json
{"method": "thread/started", "params": {"thread": {"id": "..."}}}
~~~

- id 是 **string 或 int64**（RequestId）；同一连接内客户端要保证唯一。
- 请求可以带可选 **trace** 字段（W3C traceparent/tracestate），不传不影响。
- 服务端可在任意时刻插入通知，包括在某个请求的响应之前。客户端必须按 **id** 匹配响应，不能假设下一行就是响应。[T]
- 原始接口还定义了 JSONRPCRequest / JSONRPCResponse / JSONRPCNotification / JSONRPCError 几个 schema，字段与上例一致。

### 2.2 initialize

请求参数（InitializeParams）：
| 字段 | 必填 | 说明 |
|---|---|---|
| clientInfo.name | 是 | 客户端名，例如 novai |
| clientInfo.version | 是 | 客户端版本 |
| clientInfo.title | 否 | 展示名 |
| capabilities.experimentalApi | 否 | true 才接收实验方法与字段 |
| capabilities.optOutNotificationMethods | 否 | 精确通知方法名列表，服务端不再发这些通知 |
| capabilities.requestAttestation | 否 | true 才接收 attestation/generate 请求 |

返回（InitializeResponse）：
| 字段 | 说明 |
|---|---|
| userAgent | 服务端拼接的 UA 字符串，实测含 codex-cli 版本、OS、arch 与客户端信息 [T] |
| codexHome | 服务端 **$CODEX_HOME** 的绝对路径（实测做了 realpath，/tmp 会变成 /private/tmp）[T] |
| platformFamily | unix / windows [T] |
| platformOs | macos / linux / windows [T] |

握手顺序：
~~~text
→ initialize (id=1)
← {"id":1,"result":{...}}
→ {"method":"initialized"}          // 注意：方法名就是 initialized
← 之后才会正常处理 thread/start 等业务请求
~~~

**易错点**：初始化完成通知的方法名是 **initialized**，不是 notifications/initialized。0.139.0 的 ClientNotification 只有这一个方法。[S][T]

## 3. 核心方法

“关键参数”只列接入常用的；完整字段见 /tmp/codex-proto/v2/<Params>.json。

| 方法 | 用途 | 关键参数 / 返回 | 证据 |
|---|---|---|---|
| initialize | 建连握手 | clientInfo、capabilities；返回 userAgent/codexHome/platformFamily/platformOs | [T][S] |
| thread/start | 新建会话线程 | cwd、model、modelProvider、approvalPolicy、approvalsReviewer、**sandbox**、personality、ephemeral、config、baseInstructions、developerInstructions；返回 thread 与生效配置 | [T][S] |
| thread/resume | 恢复已有线程 | threadId（必填）+ 同上的覆盖项；返回同 thread/start | [S]（实测见 §9） |
| thread/list | 列线程，分页 | limit、cursor、archived、cwd、searchTerm、sortKey、sortDirection；返回 data[]、nextCursor、backwardsCursor | [T][S] |
| thread/read | 读线程详情 | threadId、includeTurns；返回 thread | [S] |
| thread/archive | 归档线程 | threadId；返回空对象 | [S]（实测见 §9） |
| thread/unarchive | 取消归档 | threadId；返回 thread | [S] |
| thread/fork | 从已有线程分叉 | threadId + 覆盖项；返回同 thread/start | [S] |
| thread/compact/start | 触发上下文压缩 | threadId；返回空对象 | [S] |
| turn/start | 发起一轮 | threadId、input[]、cwd、model、**effort**、summary、**sandboxPolicy**、approvalPolicy、approvalsReviewer、outputSchema、personality；返回 turn | [T][S] |
| turn/steer | 轮内插话 | threadId、expectedTurnId、input[]、clientUserMessageId；返回 turnId | [S] |
| turn/interrupt | 中断一轮 | threadId、turnId；返回空对象 | [T][S] |
| review/start | 发起代码审查 | threadId、target、delivery；返回 turn + reviewThreadId | [S] |
| model/list | 列可用模型 | limit、cursor、includeHidden；返回 data[Model]、nextCursor | [T][S] |
| mcpServerStatus/list | 列 MCP 服务器状态与工具清单 | threadId、detail、limit、cursor；返回 data[]、nextCursor | [T][S] |
| mcpServer/tool/call | 调用 MCP 工具 | server、tool、threadId、arguments；返回 content[]、structuredContent?、isError?、_meta? | [S] |
| fs/readFile | 读文件 | path（绝对路径）；返回 dataBase64 | [T][S] |
| command/exec | 单独跑命令，不建线程 | command[]、cwd、env、timeoutMs、disableTimeout、tty、processId、streamStdin、streamStdoutStderr、outputBytesCap、sandboxPolicy；返回 exitCode/stdout/stderr | [T][S] |
| skills/list | 列技能 | cwds[]、forceReload；返回技能清单 | [S] |
| config/read | 读生效配置 | cwd、includeLayers；返回生效配置 | [S] |

补充说明：

- **thread/start 的 sandbox 是字符串枚举**（read-only / workspace-write / danger-full-access），而 **turn/start 与 command/exec 的 sandboxPolicy 是对象**。两者不能混用。
- **thread/start 的返回里 sandbox 是对象**（SandboxPolicy），不是请求时传的字符串。实测请求 sandbox="read-only" 返回 {type:"readOnly",networkAccess:false}。[T]
- **thread/start 实测返回比生成的 TS 多两个字段**：runtimeWorkspaceRoots、activePermissionProfile。不要用严格结构体反序列化拒收未知字段。[T]
- **thread/resume**：生成 schema 只声明了 threadId，但参数描述提到 history 和 path 三种恢复方式；0.139.0 的 properties 里没有 history/path，接入时按 threadId 实现。[S][V]
- **turn/start 的 effort** 是自由字符串，合法值要从 model/list 的 supportedReasoningEfforts 里取，不要硬编码 low/medium/high。[S]
- **UserInput** 是 tagged union：{type:"text",text}、{type:"image",url}、{type:"localImage",path}、{type:"skill",name,path}、{type:"mention",name,path}。图片走 URL 或本地绝对路径，不能直接塞 base64（schema 无此分支）。[S]
- **command/exec** 的最终响应会等进程退出、并且在该连接所有 command/exec/outputDelta 通知发完之后才返回；command 空数组会被拒绝；timeoutMs 与 disableTimeout 互斥，outputBytesCap 与 disableOutputCap 互斥。[S]
- **fs/readFile** 只接受绝对路径；返回 base64，不返回文本。[T][S]
- **thread/list** 的 cwd 过滤支持单值或列表（ThreadListCwdFilter）；archived=true 只返回归档线程。[S]

## 4. 服务端通知

下表是接入必需的子集。完整 65 个见 /tmp/codex-proto/ServerNotification.json。

| 通知 | 关键字段 | 说明 |
|---|---|---|
| thread/started | thread | 新线程建立；thread 里含 id/status/cwd 等 |
| thread/status/changed | threadId、status | status.type = notLoaded/idle/systemError/active；active 时带 activeFlags |
| turn/started | threadId、turn | 一轮开始；turn.items 初始可能为空 |
| turn/completed | threadId、turn | turn.status = completed/interrupted/failed/inProgress；失败时 turn.error 有值 |
| item/started | item、threadId、turnId、startedAtMs | 一个 item 开始；item.type 决定渲染 |
| item/completed | item、threadId、turnId、completedAtMs | 同一 item 的终态；以这条为准 |
| item/agentMessage/delta | threadId、turnId、itemId、delta | 助手正文增量，追加到同一 item |
| item/reasoning/textDelta | threadId、turnId、itemId、delta、contentIndex | 推理正文增量；summary 另有 summaryTextDelta |
| item/commandExecution/outputDelta | threadId、turnId、itemId、delta | 命令输出增量 |
| item/fileChange/outputDelta | threadId、turnId、itemId、delta | **0.139.0 已标注 deprecated，服务端不再发**；不要依赖 [S] |
| item/mcpToolCall/progress | threadId、turnId、itemId、message | MCP 工具进度文本 |
| thread/tokenUsage/updated | threadId、turnId、tokenUsage | tokenUsage = {total,last,modelContextWindow}；last 是最近一次 |
| error | error、willRetry、threadId、turnId | error = {message,codexErrorInfo,additionalDetails}；willRetry=true 时不要当致命错误 |
| warning | message、threadId? | 非致命告警（实测有技能上下文预算告警）[T] |
| serverRequest/resolved | 对应请求 id 等 | 某个服务端请求被解决后的通知 |
| turn/plan/updated | threadId、turnId、plan | 计划更新，可在 UI 展示 |
| turn/diff/updated | threadId、turnId、diff | 本轮 diff 更新 |

ThreadItem 的 type 至少包括：userMessage、agentMessage、reasoning、plan、commandExecution、fileChange、mcpToolCall、dynamicToolCall、webSearch、imageView、imageGeneration、enteredReviewMode、exitedReviewMode、contextCompaction。MCP 客户端通常只需要把 userMessage/agentMessage/reasoning/commandExecution/fileChange/mcpToolCall 做出来，其余折叠成日志。

## 5. 审批（approvals）

### 5.1 AskForApproval

thread/start、turn/start 的 approvalPolicy 取值：

| 值 | 含义 |
|---|---|
| untrusted | 只信任已知安全命令，其他都问 |
| on-failure | 先跑，失败后再问是否越权重试 |
| on-request | 由模型/运行决定何时请求审批（常用） |
| never | 从不请求审批（仍受沙箱限制） |
| {granular:{...}} | **不是字符串 granular，是对象**：{granular:{sandbox_approval:bool, rules:bool, mcp_elicitations:bool, request_permissions?:bool, skill_approval?:bool}} |

另有一个独立字段 **approvalsReviewer**：user / auto_review / guardian_subagent（legacy）。默认 user；auto_review 会用子代理做风险判断，NOVAI 接入建议先用 user。

### 5.2 服务端发起的审批请求

这些是 server → client 的请求（带 id），客户端必须回一个 result。方法名与响应形状：

| 方法 | 场景 | 关键参数 | 客户端响应 |
|---|---|---|---|
| item/commandExecution/requestApproval | 新 turn 的命令执行审批 | threadId、turnId、itemId、startedAtMs、approvalId?、reason?、command?、cwd?、commandActions?、proposedExecpolicyAmendment?、proposedNetworkPolicyAmendments? | CommandExecutionApprovalDecision |
| item/fileChange/requestApproval | 新 turn 的文件修改审批 | threadId、turnId、itemId、startedAtMs、reason?、grantRoot? | FileChangeApprovalDecision |
| item/permissions/requestApproval | 申请额外权限（网络/文件） | threadId、turnId、itemId、environmentId、startedAtMs、cwd、reason、permissions{network,fileSystem} | {permissions:GrantedPermissionProfile, scope:"turn"或"session", strictAutoReview?} |
| item/tool/requestUserInput | 实验：向用户提问 | threadId、turnId、itemId、questions[{id,header,question,isOther,isSecret,options?}] | {answers:{<questionId>:{answers:string[]}}} |
| mcpServer/elicitation/request | MCP elicitation | threadId、turnId?、serverName、mode=form或url、message、requestedSchema或url、elicitationId、_meta | {action:"accept"或"decline"或"cancel", content, _meta} |
| execCommandApproval | 旧 turn 的命令审批 | conversationId、callId、approvalId、command[]、cwd、reason、parsedCmd | {decision:ReviewDecision} |
| applyPatchApproval | 旧 turn 的补丁审批 | conversationId、callId、fileChanges、reason、grantRoot | {decision:ReviewDecision} |

非审批的 server request 还有：item/tool/call（动态工具调用）、account/chatgptAuthTokens/refresh、attestation/generate。不要把它们当审批，但同样要按 id 回包，否则连接会挂起。

### 5.3 decision 取值（两套，别混）

新版（turn/start 发起的轮次）：

- CommandExecutionApprovalDecision：
  - accept
  - acceptForSession
  - {acceptWithExecpolicyAmendment:{execpolicy_amendment}}
  - {applyNetworkPolicyAmendment:{network_policy_amendment}}
  - decline
  - cancel
- FileChangeApprovalDecision：
  - accept
  - acceptForSession
  - decline
  - cancel

旧版（execCommandApproval / applyPatchApproval）：

- ReviewDecision：
  - approved
  - approved_for_session
  - {approved_execpolicy_amendment:{proposed_execpolicy_amendment}}
  - {network_policy_amendment:{network_policy_amendment}}
  - denied
  - timed_out
  - abort

**易错点**：新版用 accept/decline/cancel，旧版用 approved/denied/abort；不要只实现一套。v2 没有 timed_out，超时应回 cancel；legacy 才有 timed_out。[S]

### 5.4 接入建议

- 收到请求先按 id 记录下来，UI 决策后回 {id, result}；同一 id 只回一次。
- 对未知审批方法回 JSON-RPC 错误（-32601），不要静默丢弃，否则服务端会一直等。
- 用户关闭面板/超时：命令与文件变更回 cancel；legacy 回 abort 或 timed_out。
- 审批期间 turn 仍处于 active，不要因为等待审批就发 turn/interrupt。

## 6. 沙箱与执行上下文

### 6.1 两种类型

| 使用位置 | 字段 | 形状 |
|---|---|---|
| thread/start | sandbox | 字符串：read-only / workspace-write / danger-full-access |
| turn/start | sandboxPolicy | 对象（SandboxPolicy） |
| command/exec | sandboxPolicy | 对象（SandboxPolicy） |
| thread/start、thread/resume 的返回 | sandbox | 对象（SandboxPolicy） |

SandboxPolicy 四种：

~~~json
{"type":"dangerFullAccess"}
{"type":"readOnly","networkAccess":false}
{"type":"externalSandbox","networkAccess":"restricted"}
{"type":"workspaceWrite","writableRoots":["/abs/path"],"networkAccess":false,"excludeTmpdirEnvVar":false,"excludeSlashTmp":false}
~~~

- networkAccess：readOnly/workspaceWrite 是 boolean；externalSandbox 是 "restricted" 或 "enabled"。
- workspaceWrite 的 writableRoots 是绝对路径数组；excludeTmpdirEnvVar / excludeSlashTmp 控制是否排除临时目录。
- dangerFullAccess 没有额外字段，风险最高，接入时不要做默认值。

### 6.2 thread/start / turn/start 的常用字段

| 字段 | thread/start | turn/start | 说明 |
|---|---|---|---|
| cwd | 有 | 有（覆盖本轮及后续） | 绝对路径；返回会被规范化 |
| model | 有 | 有 | 模型 id，如 gpt-5.5 [T] |
| modelProvider | 有 | 无 | 如 openai |
| approvalPolicy | 有 | 有 | AskForApproval |
| approvalsReviewer | 有 | 有 | user / auto_review / guardian_subagent |
| sandbox | 有（字符串） | 无 | 线程级沙箱 |
| sandboxPolicy | 无 | 有（对象） | 轮级沙箱 |
| effort | 无 | 有 | ReasoningEffort 字符串，取自 model/list |
| summary | 无 | 有 | 推理摘要策略 |
| personality | 有 | 有 | 人格/语气 |
| outputSchema | 无 | 有 | 约束最终助手消息的 JSON Schema |
| ephemeral | 有 | 无 | 不落盘的线程 |
| config | 有 | 无 | 任意配置覆盖对象 |

thread/start 还支持 baseInstructions、developerInstructions、serviceName、serviceTier、threadSource、sessionStartSource；thread/resume 支持大部分覆盖项。完整字段以 schema 为准。

## 7. 一轮 turn 的事件顺序

下面是正常一轮的理想顺序；标 [T] 的是本机实际观察到的片段，完整模型输出因本机未登录未跑通，标 [S]/[V]。

~~~text
→ turn/start {threadId, input:[{type:"text",text:"..."}]}
← result {turn:{id,status:"inProgress",items:[]}}
← thread/status/changed {status:{type:"active"}}            [T]
← turn/started {turn}                                       [T]
← warning {message}                                         [T]（可选）
← item/started {item:{type:"userMessage",...}}              [T]
← item/completed {item:{type:"userMessage",...}}            [T]
← item/started {item:{type:"reasoning"/"agentMessage",...}} [S]
← item/reasoning/textDelta / item/reasoning/summaryTextDelta [S]
← item/agentMessage/delta ...                               [S]
← item/started + item/commandExecution/outputDelta + item/completed（有工具时）[S]
← thread/tokenUsage/updated {tokenUsage}                    [S]
← turn/completed {turn:{status:"completed"}}                [S]
~~~

- 失败时可能先来 error 通知（willRetry=true 表示会重试），最终 turn/completed 的 turn.status=failed 且 turn.error 有值。
- 用户中断：turn/interrupt 返回空对象，随后 turn/completed 的 status=interrupted。
- 审批请求会插在 item 事件之间，审批完成后再继续；审批期间不要认为 turn 卡死。
- item/started 与 item/completed 的 item.id 相同；增量通知按 itemId 聚合。最终渲染以 item/completed 为准，避免中间态丢字段。

## 8. 错误、分页、超时

### 8.1 错误对象

JSON-RPC 错误：
~~~json
{"error": {"code": -32600, "message": "...", "data": null}, "id": 1}
~~~

| 码 | 本机实测场景 | 说明 |
|---|---|---|
| -32600 | thread/resume / thread/archive 返回 “no rollout found for thread id ...” | 请求本身可解析但目标状态不满足；不要一律当参数错误 [T] |
| -32603 | fs/readFile 读不存在的文件 → “No such file or directory (os error 2)” | 服务端内部/文件错误 [T] |
| -32700 | 未实测 | 标准 JSON 解析错误（按 JSON-RPC 约定处理）[V] |
| -32601 | 未实测 | 未知方法 |
| -32602 | 未实测 | 参数非法 |

turn 级错误走 error 通知，不走 JSON-RPC error；两者要分开处理。

### 8.2 分页

- thread/list：返回 data、nextCursor、backwardsCursor。nextCursor=null 表示没有下一页；backwardsCursor 用于反向翻页（仅该接口有）。
- model/list：返回 data、nextCursor。
- mcpServerStatus/list：返回 data、nextCursor。
- cursor 是服务端生成的不透明字符串，不要自己拼；不要假设分页大小固定。
- thread/list 的 archived、cwd、searchTerm、sourceKinds 都会影响结果集；翻页时保持这些过滤条件不变。

### 8.3 超时与长时间操作

- **command/exec**：timeoutMs 控制命令超时，disableTimeout=true 关闭；outputBytesCap 限制单流捕获字节，disableOutputCap=true 关闭；两者都互斥。PTY/流式必须给 processId，并用 command/exec/write、command/exec/resize、command/exec/terminate 操作。
- **turn**：TurnStartParams 没有 timeout 字段；客户端要自己做 UI 超时/心跳，超时用 turn/interrupt（threadId + turnId），不要直接杀进程。
- **审批**：服务端没有在 schema 里暴露审批超时字段；legacy 的 ReviewDecision 有 timed_out，v2 用 cancel。客户端应自己设等待上限。[V]
- **initialize/thread/start**：schema 无超时字段；客户端应设连接/首包超时，并在超时后重启 app-server，不要复用半死连接。
- app-server 的 stderr 可能包含技能加载错误（实测有），不影响协议；但连续断连要把 stderr 末尾带上，便于定位。

## 9. 实测结论与待验证清单

### 9.1 已在 0.139.0 实测 [T]

- stdio 一行一条 JSON-RPC；initialize → initialized 握手成功。
- initialize 返回 userAgent/codexHome/platformFamily/platformOs。
- thread/start 成功，返回 thread、model、modelProvider、cwd、approvalPolicy、approvalsReviewer、sandbox（对象）、reasoningEffort，以及生成 TS 里没有的 runtimeWorkspaceRoots、activePermissionProfile。
- thread/list 成功，返回 data/nextCursor/backwardsCursor；空库时 data=[]、nextCursor=null。
- model/list 成功，返回 gpt-5.5 等模型与 supportedReasoningEfforts。
- turn/start 成功返回 turn；随后收到 thread/status/changed(active)、turn/started、warning、item/started(userMessage)、item/completed(userMessage)、error(willRetry)。
- turn/interrupt 成功返回空对象。
- fs/readFile 成功返回 dataBase64；读不存在文件返回 -32603。
- command/exec 成功返回 exitCode/stdout/stderr；echo 测试 exitCode=0。
- mcpServerStatus/list 成功返回 data=[]、nextCursor=null。
- 通知可在响应前到达（例如 remoteControl/status/changed）。

### 9.2 只来自生成 schema [S]

- 所有审批请求与 decision 枚举。
- review/start、thread/fork、thread/read、thread/unarchive、thread/compact/start。
- mcpServer/tool/call。
- 大多数 item 子类型与增量通知。
- 实验方法与字段（是否出现在当前产物取决于生成时是否带 --experimental）。

### 9.3 接入时必须验证 [V] / 已知差异

1. **thread/resume 的 rollout 时序**：thread/start 成功后立刻 thread/resume 或 thread/archive，实测都报 -32600 “no rollout found”。等待 2 秒仍失败；可能要先完成一轮或等线程落盘。接入时要验证“新建后立即恢复/归档”的真实行为，别假设 thread/start 返回的 path 已经可读。
2. **thread/resume 的 history/path 参数**：schema 描述提到三种恢复方式，但 properties 只有 threadId。不要按描述传 history/path，除非重新生成 schema 确认。
3. **thread/start 返回多字段**：runtimeWorkspaceRoots、activePermissionProfile 不在生成的 ThreadStartResponse.ts 里；用宽松解析。
4. **审批全链路**：本机探测没有触发 exec/patch 审批；需要构造一次真实命令/补丁，验证请求方法、decision 取值、审批后 turn 继续。
5. **review/start**：target 的四种形状、delivery=inline/detached 的 reviewThreadId 行为未实测。
6. **mcpServer/tool/call**：需要真实 MCP server 验证 content/structuredContent/isError/_meta 的形状。
7. **实验能力**：capabilities.experimentalApi=true 时才会收到实验方法与字段；不开时不要依赖。
8. **Windows**：platformFamily/platformOs、windowsSandbox/setupStart、windows/worldWritableWarning 未在 macOS 验证。
9. **ws/unix 传输**：--listen ws:// 与 unix:// 未实测，本文只保证 stdio。
10. **item/fileChange/outputDelta**：0.139.0 生成注释明确“服务端不再发”，不要按旧文档实现。

## 10. 复现与 diff

~~~bash
codex --version
codex app-server --help
codex app-server generate-json-schema --out /tmp/codex-proto.new
codex app-server generate-ts --out /tmp/codex-ts.new
diff -ru /tmp/codex-proto /tmp/codex-proto.new | head -200
~~~

- 关键文件：
  - /tmp/codex-proto/ClientRequest.json（请求方法）
  - /tmp/codex-proto/ServerRequest.json（服务端请求/审批）
  - /tmp/codex-proto/ServerNotification.json（通知）
  - /tmp/codex-proto/v2/（各 Params/Response 单文件）
  - /tmp/codex-ts/ClientRequest.ts、ServerNotification.ts、ServerRequest.ts
  - /tmp/codex-ts/v2/ThreadStartResponse.ts、TurnStartResponse.ts、CommandExecutionApprovalDecision.ts、FileChangeApprovalDecision.ts、SandboxPolicy.ts
- 实测脚本：/tmp/probe_appserver2.py（握手、thread/start、turn/start、fs、command/exec）、/tmp/probe_appserver3.py（事件、interrupt、MCP 状态、错误通知）。
