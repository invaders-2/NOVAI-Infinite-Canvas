# NOVAI AGENT_TOOLS → MCP 工具对照表

> 基线：**feat/codex-assistant @ 2fd91a1d**。
> 工具注册表：[main.py](../main.py#L50013)（AGENT_TOOLS 实测 **43**：基础 34 + 运行时注册 9）；旧 MCP 工具：[server/mcp/server_tools.py](../server/mcp/server_tools.py#L1098)（**7** 个）；工具目录接口：[main.py](../main.py#L54057)（GET /api/agent/tools）。
> 本文只描述映射与预算口径，不复制第二份 schema。落地时 tools/list 的 inputSchema 必须从 /api/agent/tools 动态取。

## 0. 图例

**花额度**

- —：不触发任何生成
- 图×N：消耗 N 次图片生成
- 视频×N：消耗 N 次视频生成
- 图/视频×N：按调用参数决定模态，消耗 N 次
- 条件：只有特定参数才消耗（见单元格说明）
- 可能（脚本）：工具本身不计费，但脚本内部可能调付费接口

**预算闸门**

- 是：计入 step_units 与模态，托管档按 grant 拦截，非托管档按已批准方案额度拦截
- 条件：只有产生 units 的调用才拦
- 否：不计入、不拦截（不等于免费，见脚注）
- 否（见脚注）：当前实现有缺口，MCP 适配层必须自己补确认/计数

**BEAT 事件 / 画布写入**

- **R**：只读；运行 SSE 里是 step_start/step_result，无 canvas_ops
- **W**：写画布；step_result.canvas_ops 里的 nodes_upsert / nodes_patch / nodes_remove / connections_upsert / connections_remove；同时触发画布广播
- **G**：生成；W + 建生成节点 / 发任务。直调 API 会立即发起；BEAT 面板内的助手在多数步骤只建节点并返回 status=ready_to_generate，等用户在待生成卡片点执行
- **A**：写资产库 / 项目记忆 / 技能文件，不动画布
- **S**：只写时间线建议（node.data.tlSugs），用户在建议轨点 ✓ 才应用
- **C**：需要额外确认（删除 / force / 技能脚本 / Photoshop 写回），运行时会发 confirm_required

## 1. 暴露规则

1. **43 个 AGENT_TOOLS**（MCP 动态工具）：MCP 名统一为 **shotpad_<原名>**，例如 list_canvases → shotpad_list_canvases。43 = 34 个基础工具 + 9 个运行时注册：canvas_cli、read_node、search_canvas、read_table、canvas_diff、view_image、recall_step、photoshop_open_node、photoshop_fetch_node。
2. **旧 7 个 MCP 工具保持原名**（它们本来就有 shotpad_ 前缀）：shotpad_canvas_list / shotpad_canvas_get / shotpad_canvas_create / shotpad_node_create / shotpad_node_update / shotpad_node_delete / shotpad_image_generate。不要再加一层前缀。
3. **新增 4 个固定工具**：shotpad_task_wait / shotpad_view_media / shotpad_export_nodes / shotpad_import_files。
4. **合计**：MCP tools/list = **11 个固定**（旧 7 + 新 4）+ **43 个动态** = **54 个**（读工具开关关闭时为 11 + 37 = 48）。11 个固定工具不要再算进 43。
5. **不映射**：联网工具（启用时）web_search、fetch_url、search_images、find_similar_images；外部 MCP 工具 **mcp__***（见 §6）。读工具与 Photoshop 工具已纳入 43，不再排除。
6. 旧 7 个与新 43 个没有完全同名冲突：shotpad_image_generate（旧）与 shotpad_generate_image（新）是两个工具，语义相似但预算行为不同，见 §4。
7. tools/list 的 **name / description / inputSchema 从 GET /api/agent/tools 动态生成**，只对名称做前缀、对旧 7/新 4 用本地静态定义；不要手抄 43 份 schema。工具被 feature flag 隐藏时跳过，不要让整个列表失败。
8. 工具描述直接复用后端 description（可截断展示，但不要改写语义），避免两处漂移。
9. 建议在 MCP tool annotations 里标 readOnlyHint / destructiveHint，来源就是下表的 R/W/G/C。

**9 个运行时工具的来源**

- **canvas_cli**：字面量注册表之后追加（[main.py](../main.py#L50469) 调 _agent_canvas_cli.build_tool_entry(AGENT_TOOLS)）。
- **6 个读工具**（read_node / search_canvas / read_table / canvas_diff / view_image / recall_step）：运行时调用 _agent_v2_read_tool_entries() 注入（[main.py](../main.py#L52666)），受 _agent_v2_read_tools_enabled() 开关控制。
- **2 个 Photoshop 工具**（photoshop_open_node / photoshop_fetch_node）：运行时用 _ps_bridge.agent_tool_entries() 追加（[main.py](../main.py#L64449)）。

这 9 个不属于 34 个基础条目，所以静态数 34、运行时实测 43；读工具关闭时是 37。

## 2. 43 个 AGENT_TOOLS 总表

| # | 原工具 | MCP 工具名 | 一句话用途 | 花额度 | 预算闸门 | BEAT / 画布 |
|---|---|---|---|---|---|---|
| 1 | list_canvases | shotpad_list_canvases | 列画布（标题/类型/节点数），返回 canvas_id | — | — | R |
| 2 | get_canvas | shotpad_get_canvas | 读画布快照摘要（节点/连线/视口） | — | — | R |
| 3 | create_node | shotpad_create_node | 建 prompt/image/video/text/table/batch/audio/timeline 节点，可自动连线 | 条件：type=batch 且 run=true 按表格行数；type=audio 且 run=true 算 1；其余建节点不算 | 条件 | W；batch/audio 跑起来时是 G |
| 4 | delete_node | shotpad_delete_node | 删节点；被连线引用时需 force=true | — | — | W + C（confirm_kind=delete） |
| 5 | connect_nodes | shotpad_connect_nodes | 连上游→下游，校验类型/方向/环路 | — | — | W（connections_upsert） |
| 6 | disconnect_nodes | shotpad_disconnect_nodes | 断开一条连线 | — | — | W（connections_remove） |
| 7 | update_node | shotpad_update_node | 改标题/提示词/生成参数/表格行/坐标 | — | — | W（nodes_patch） |
| 8 | run_generation | shotpad_run_generation | 运行已有图片/视频节点；已有结果时新开结果节点 | 图/视频×count（默认节点当前张数） | 是 | G |
| 9 | generate_image | shotpad_generate_image | 建“提示词→图片”管线并联线、发起生成 | 图×count（默认 1） | 是 | G（直调立即发任务；BEAT 内可能只建节点） |
| 10 | generate_video | shotpad_generate_video | 建“提示词→视频”管线并联线、发起生成（含动作迁移） | 视频×count（默认 1） | 是 | G |
| 11 | batch_generate | shotpad_batch_generate | 建“多维表格→批量”并逐行出图/视频 | 图/视频×rows（run=false 为 0） | 是 | G（表格节点 + 批量节点） |
| 12 | run_batch | shotpad_run_batch | 运行已有批量节点/表格，可只重跑指定行 | 图/视频×选中行数 | 是 | G |
| 13 | list_templates | shotpad_list_templates | 列资产库里的流程模板 | — | — | R |
| 14 | save_template | shotpad_save_template | 把一组节点存成工作流模板 | — | — | A |
| 15 | apply_template | shotpad_apply_template | 按模板搭整套节点，可自动跑完 | 图/视频×模板 units | 是 | G + W |
| 16 | remember | shotpad_remember | 写项目长期记忆（canvas 或 global） | — | — | A |
| 17 | forget | shotpad_forget | 删一条项目记忆 | — | — | A |
| 18 | run_downstream | shotpad_run_downstream | 顺连线把下游未出结果的节点跑完 | 图/视频×下游待跑 units | 是 | G |
| 19 | arrange_canvas | shotpad_arrange_canvas | 按流程整理画布布局，只挪位置 | — | — | W（仅坐标） |
| 20 | refine_prompt | shotpad_refine_prompt | 改写提示词，只出候选，不写入 | — | — | R（候选由前端应用） |
| 21 | use_asset | shotpad_use_asset | 素材库检索，返回 URL 供参考图 | — | — | R |
| 22 | save_asset | shotpad_save_asset | 把画布结果/上传素材存进素材库 | — | — | A |
| 23 | save_product | shotpad_save_product | 新建/更新产品档案与角度图 | — | — | A |
| 24 | activate_skill | shotpad_activate_skill | 加载技能完整说明 | — | — | R |
| 25 | install_skill | shotpad_install_skill | 从 RedSkill/HTTPS/GitHub 安装技能 | — | — | A（写技能目录） |
| 26 | run_skill_script | shotpad_run_skill_script | 在技能目录内跑自带脚本，需用户确认 | 可能（脚本） | 否（见脚注） | A + C（confirm_required） |
| 27 | lipsync_video | shotpad_lipsync_video | 声音克隆 + 视频重新对口型 | 视频×1（另含 TTS/声音克隆） | 否（见脚注） | G |
| 28 | check_task | shotpad_check_task | 查任务状态与结果 URL | — | — | R |
| 29 | review_table | shotpad_review_table | 只读自检表格/批量节点 | — | — | R |
| 30 | analyze_video | shotpad_analyze_video | 抽帧 + 转写 + 硬切点，读参考视频 | —（视觉/ASR token） | — | R（产物文件 + 下一轮看图） |
| 31 | depth_capture | shotpad_depth_capture | 本机把视频转深度动作通道 | — | — | R（产物文件） |
| 32 | mux_audio | shotpad_mux_audio | 本机把原声贴回成片 | — | — | R（产物文件） |
| 33 | edit_timeline | shotpad_edit_timeline | 查看时间线并算剪辑建议，不直接改片 | — | — | S |
| 34 | canvas_action | shotpad_canvas_action | 画布组件统一入口（20 个动作，见 §3） | 按动作：模型编辑算图，视频编辑算视频 | 是（仅模型/视频动作） | W + G（本机动作只 W） |
| 35 | canvas_cli | shotpad_canvas_cli | 元工具：一条命令路由到内层真实工具（command + args） | 随命令（命令表含图片/视频/批量生成） | 随内层 | 随内层（W/G/C 由展开后的工具决定） |
| 36 | read_node | shotpad_read_node | 读节点全文/提示词/参数/上下游/结果地址/版本数 | — | — | R |
| 37 | search_canvas | shotpad_search_canvas | 按标题/正文/提示词搜节点，可按类型与状态过滤 | — | — | R |
| 38 | read_table | shotpad_read_table | 读多维表格列/行/输入通道，也可读上传的 xlsx/csv | — | — | R |
| 39 | canvas_diff | shotpad_canvas_diff | 比较两份画布快照，说明上次对话以来改了什么 | — | — | R |
| 40 | view_image | shotpad_view_image | 登记一张图片/视频封面，下一轮交给模型看 | — | — | R（下一轮看图，不改画布） |
| 41 | recall_step | shotpad_recall_step | 取回本次运行中被折叠的某步工具结果原文 | — | — | R |
| 42 | photoshop_open_node | shotpad_photoshop_open_node | 把画布图片副本送入 Photoshop 打开，返回 doc_id | — | — | C（要确认；不改画布，写 PS 桥状态） |
| 43 | photoshop_fetch_node | shotpad_photoshop_fetch_node | 把 Photoshop 改好的图导出成新节点放回画布，原节点不动 | — | — | W + C（写画布，要确认） |

脚注：

- **否（见脚注）**：当前 main.py 的 step_units 没有计入这两类花费。lipsync_video 出现在 AGENT_PLAN_GENERATION_TOOLS（方案阶段会估算），但 _agent_step_generation_units 返回 0；run_skill_script 完全没有 units。MCP 适配层必须在调用前额外确认并计数，否则托管档会漏拦。
- **check_task** 只读；需要等结果时用新增的 shotpad_task_wait，不要让模型轮询。
- **edit_timeline** 的“写”只是建议；MCP 调用后画布不会变，必须由用户在建议轨确认。
- **create_node** 的 type=image/video 只建节点，不自动生成（直调与 BEAT 都是）；要生成用 generate_image / generate_video / run_generation。
- **apply_template / run_downstream / run_batch** 的 units 由后端 validate 计算，不是简单 1；MCP 预检要读返回或按同一套规则估算。
- **canvas_cli** 是元工具：运行循环会先按 server/agents/cli_spec.py 把它展开成内层真实工具，再走预算/确认/undo 闸门；它的 run() 被直接调用会报 canvas_cli_not_expanded。MCP 若暴露 shotpad_canvas_cli，必须在适配层展开，不能直接 POST /api/agent/tools/canvas_cli。
- **read_node / search_canvas / read_table / canvas_diff / view_image / recall_step** 由 _agent_v2_read_tool_entries() 在运行时注入，受 _agent_v2_read_tools_enabled() 开关控制；目标运行时实测为 43，关闭读工具时是 37。
- **photoshop_open_node / photoshop_fetch_node** 需要 Photoshop 桥接可用；两者都在 AGENT_PLAN_CONFIRM_TOOLS 里，需要用户确认；open 只写 PS 桥状态与副本，fetch 才把新图写成画布新节点。

## 3. canvas_action 的 20 个动作

| 分组 | action | 用途 | 花额度 | 闸门 | BEAT / 画布 |
|---|---|---|---|---|---|
| 本机 | group | 把多个节点收成分组 | — | — | W |
| 本机 | stack | 收成堆叠（同产品多角度/同批素材） | — | — | W |
| 本机 | rotate | 旋转/水平翻转/垂直翻转 | — | — | W |
| 本机 | crop | 居中按比例裁，或按 box 自定义裁 | — | — | W |
| 本机 | split | 宫格切分（1–8 行/列） | — | — | W |
| 本机 | upscale | 本地高清放大到 2k/4k | — | — | W |
| 本机 | cutout | 本地抠图成透明 PNG | — | — | W |
| 本机 | adjust | 调色（亮度/对比度/饱和/冷暖/锐化） | — | — | W |
| 模型 | angle | 多角度换机位 | 图×1 | 是 | G（结果落新节点） |
| 模型 | relight | 重打光 | 图×1 | 是 | G |
| 模型 | whitemodel | 产品石膏白模/人物白色人台/清空商品 | 图×1 | 是 | G |
| 模型 | enhance | AI 高清增强 2× | 图×1 | 是 | G |
| 模型 | outpaint | 扩图到目标比例或指定边距 | 图×1 | 是 | G |
| 模型 | erase | 擦除圈选区域 | 图×1 | 是 | G |
| 模型 | redraw | 局部重绘，可带新品参考图 | 图×1 | 是 | G |
| 视频 | video_replace | 换掉视频里的目标 | 视频×1 | 是 | G |
| 视频 | video_remove | 移除视频里的目标 | 视频×1 | 是 | G |
| 视频 | video_extend | 视频续写（前接/后接） | 视频×1 | 是 | G |
| 视频 | video_retake | 换机位重拍 | 视频×1 | 是 | G |
| 解析 | parse_storyboard | 把视频拆成分镜表（首帧/起止/景别/运镜） | —（视觉模型 token） | — | W（表格节点 + 连线） |

- 本机 8 个动作由服务端直接做完，不调生成接口；模型 7 个动作走“待生成卡片”，由用户选图片模型；视频 4 个动作走视频编辑/延长，用户选支持该方式的视频模型。
- parse_storyboard 不是生成，但会用视觉模型看片，产生模型 token 费用；不要按“免费”对外承诺。
- canvas_action 的 node_id 必须是图片节点（group/stack 除外），视频动作必须是视频节点；结果一律落新节点并从原图连线，原节点不动。

## 4. 旧 7 个 MCP 工具（保持原名）

| 原名 | 用途 | 花额度 | 预算闸门 | 说明 |
|---|---|---|---|---|
| shotpad_canvas_list | 列画布 | — | — | 走 /api/canvases |
| shotpad_canvas_get | 读画布摘要 | — | — | 只读 |
| shotpad_canvas_create | 新建画布 | — | — | 写数据，不写画布节点 |
| shotpad_node_create | 建节点（text/prompt/image/video） | — | — | 只建节点，不触发生成 |
| shotpad_node_update | 改节点标题/文本/参数 | — | — | 写画布 |
| shotpad_node_delete | 删节点 | — | — | 不可撤销；被引用时后端返回需确认错误 |
| shotpad_image_generate | 触发一次图片生成 | 图×1 | **否**（直调旧接口） | 内部直接 POST /api/agent/tools/generate_image，没有 run grant，不过托管预算；保留兼容，新接入优先用 shotpad_generate_image + MCP 预算层 |

## 5. 新增 4 个 MCP 工具（待实现）

| 名称 | 用途 | 花额度 | 闸门 | 写入 / 语义约定 |
|---|---|---|---|---|
| shotpad_task_wait | 等一个或多个 task 结束，返回状态与结果 URL | — | — | R；建议长轮询分片（例如每次最多 25 秒），避免 MCP 客户端超时；超时返回 still_running，不取消任务 |
| shotpad_view_media | 把图片/视频封面/音频作为 MCP 内容返回给客户端看 | — | — | R；图片走 MCP image content，视频/音频给 resource_link 或 URL；不要把整段 base64 塞进文本 |
| shotpad_export_nodes | 把选中节点的结果导出到指定目录/压缩包 | — | — | 写文件系统，不改画布；必须限制根目录、拒绝路径穿越、限制单文件与总量 |
| shotpad_import_files | 把本地文件导入画布/素材库 | — | — | W/A；限制扩展名、大小、数量；导入后是否触发生成由参数决定，默认不触发 |

- 这 4 个不在 AGENT_TOOLS 里，schema 用本地定义；其余 43 个不要手写 schema。
- 命名与旧 7 个不冲突；实现时不要复用 shotpad_image_generate 这种“旧接口直调”路径来绕过预算。

## 6. mcp__* 不映射

运行时的 AGENT_TOOLS 目录会通过 _mcp_registry.agent_tool_entries() 追加**外部 MCP 工具**，名字形如 **mcp__<server>__<tool>**（见 main.py 的 _agent_build_tools_catalog）。这些工具：

- **不映射成 shotpad_* 再导出**：会造成同名/递归代理、凭据扩散和工具列表爆炸。
- 由 Codex 自己配置的 MCP 服务器直接提供；NOVAI 侧只把它们当内部工具用。
- tools/list 过滤器要显式排除 **name.startsWith("mcp__")** 与联网工具；读工具和 Photoshop 工具已纳入 43，不要排除。
- 不要用“总数=43”来过滤，因为运行时目录还会因 feature flag 变化；用 allowlist。

## 7. 预算分类与闸门

### 7.1 后端口径（已实现）

- 一步的模态：_agent_step_modality(tool, args) → image / video / audio / 空。
- 一步的单位：_agent_step_generation_units(tool, args, canvas_id) → 真实生成次数；不花钱的步骤返回 0。
- 托管档（autonomy=managed）：只有 units>0 且模态非空才检查；上限取运行状态里的 budget_grant（由 POST /api/agent/runs/{run_id}/budget 写入，image/video/audio 各 {provider, model, max}）；不够就发 **budget_required** 并挂起（run_suspended reason=budget），补额度后 resume。
- 非托管档（collab/auto）：用户批准方案后，budget_units 是本次运行的花钱上限；超出会发 **confirm_required**（confirm_kind=budget），不会偷偷执行。
- 单次运行生图还有安全阀 **NOVAI_AGENT_IMAGE_MAX**，默认 4 张/次运行（只在有 run_id 且统计 artifacts 时生效）；它不是托管预算，别和 20 张的会话额度混为一谈。
- grant 合并规则：POST /budget 取新旧 max 的较大者，不缩小已授权额度。

### 7.2 花费分类

| 类别 | 工具 / 动作 | 计数 |
|---|---|---|
| 图片 | generate_image、run_generation(image)、batch_generate(media=image)、run_batch(image)、apply_template(image)、run_downstream(image)、canvas_action 的 angle/relight/whitemodel/enhance/outpaint/erase/redraw | 每张 1 次 |
| 视频 | generate_video、run_generation(video)、batch_generate(media=video)、run_batch(video)、apply_template(video)、run_downstream(video)、canvas_action 的 video_replace/video_remove/video_extend/video_retake、lipsync_video | 每条 1 次 |
| 音频/TTS/音乐 | create_node(type=audio, run=true)、lipsync_video 的克隆/配音部分 | 每次 1 次（lipsync 当前未单独计） |
| 批量 | batch_generate / run_batch / create_node(type=batch, run=true) | 按行数（或选中行数） |
| 下游/模板 | run_downstream / apply_template | 按 validate 算出的 units |
| 嘴唇 | lipsync_video | 视频 1 次；当前不在 step_units，需 MCP 补 |
| 技能脚本 | run_skill_script | 当前不计数；脚本可能自行调付费接口，必须人工确认 |
| 解析/理解 | analyze_video、parse_storyboard | 不花生成额度，花模型 token/ASR |
| 元工具 | canvas_cli | 按展开后的内层命令计；可能图/视频/批量，也可能完全不花 |
| 纯画布读写/理解 | list/get/connect/disconnect/update/delete/arrange/refine/use_asset/save_asset/save_product/remember/forget/check_task/review_table/edit_timeline、read_node/search_canvas/read_table/canvas_diff/view_image/recall_step、photoshop_open_node/photoshop_fetch_node | 不计 |

### 7.3 MCP 默认额度口径

默认 envelope（MCP 适配层约定，**待落地**）：

- image.max = **20 张**
- video.max = **2 条**
- audio.max = **待定**（建议 20 次配音/音乐；接入前先定，未授权=0）
- 计数维度：每个 MCP 会话 + 每个 canvas 独立累计；切换 canvas 不清零，避免跨画布绕过。
- 两条线独立计数，**不是可互换的积分池**；20 张图与 2 条视频分别算。
- 调用前预检：used + units > max → 不调用后端，直接返回 MCP 工具错误 {code:"budget_required", modality, units, used, max, needs}。批量调用整批拒绝，不要悄悄截断行数。
- 成功后累加 units；失败/取消不累加（若后端已产生任务，以 task 状态为准）。
- 旧 7 个工具和 mcp__* 不受这层预算；shotpad_image_generate 是旧接口直调，明确标注“不过 MCP 预算”。新接入统一走 shotpad_generate_image。
- 每次 tools/call 的返回里建议带 budget_used/budget_left，方便客户端展示；不要只在错误时才告诉用户。

## 8. 事件与画布写入

### 8.1 运行 SSE（BEAT 面板）

- **step_start**：索引、tool、args、description、command 预览。
- **step_result**：ok/result/message；写画布时附 **canvas_ops**：
  - nodes_upsert：新建节点整条下发
  - nodes_patch：[{id, set, unset}]，按字段合并，不覆盖用户同时改的其它字段
  - nodes_remove：删除的节点 id
  - connections_upsert / connections_remove：连线增删
- 运行循环在一步结束后对比前后画布生成 canvas_ops，并调用 manager.broadcast_canvas_updated 广播；artifact_updated 单独发文件产物。
- 生成：BEAT 运行里 _AGENT_BEAT_DEFER_GEN 通常置 true，generate_image/video/batch/run_generation 多数只建节点并返回 status=ready_to_generate，等用户待生成卡片；任务完成后画布事件回灌，运行侧出现 waiting / review。非 BEAT 的直调上下文该开关为 false，会立即发起任务。

### 8.2 直调 /api/agent/tools

- 直接 POST /api/agent/tools/{tool} 只返回 {ok, tool, result, message}；**没有 canvas_ops**（那是运行 SSE 的字段）。
- 直调不设置 BEAT defer，生成工具会立即发起任务；不要把它当“只建节点”。
- 直调也不经过 run 级 budget_grant；MCP 要自己按 §7 预检/计数。
- canvas_cli 不能直调：agent_execute_step 会直接执行它的 run()，而 run() 固定抛 canvas_cli_not_expanded；MCP 必须按 server/agents/cli_spec.py 先展开成内层工具再调用。
- 需要画布 diff：调用后 GET 画布快照自行对比，或在 MCP 层另外封装运行 API；不要伪造 canvas_ops。

### 8.3 特殊写入

- edit_timeline：只写 node.data.tlSugs 的建议，用户在建议轨点 ✓ 才把 node.clips 换成建议 payload；MCP 不能替用户确认。
- refine_prompt：只返回 candidates，不写节点；要落库得再调 update_node。
- arrange_canvas：只改坐标；虽然 mutates_canvas=false，直调仍会改画布。
- save_template / save_asset / save_product / remember / forget / install_skill：写资产库/记忆/技能目录，不产生 canvas_ops。
- photoshop_open_node：只写 PS 桥状态与图片副本，不改画布；photoshop_fetch_node：把 PS 导出图写成画布新节点，原节点不动。
- run_skill_script：产物以 URL/artifact 返回；可能写文件系统，不能当只读。

## 9. 待确认事项

1. **audio.max**：默认 envelope 只定了 20 图/2 视频；音频/TTS/音乐的上限未定。
2. **shotpad_task_wait 的超时与分片**：单次最长等多久、超时返回 still_running 还是错误、是否支持多 task。
3. **shotpad_view_media 的返回形态**：MCP image content / resource_link / URL 三选一，取决于客户端能力。
4. **shotpad_export_nodes / shotpad_import_files 的路径与权限**：允许的根目录、大小/类型限制、是否允许覆盖。
5. **run_skill_script 的预算缺口**：当前 step_units 不计，脚本可能外部付费；MCP 是否强制每次确认、是否给单独 skill 额度。
6. **lipsync_video 的预算缺口**：当前 step_units 返回 0，但方案阶段会计入；需要在后端补 units 或在 MCP 层单独计数。
7. **旧 7 个是否继续暴露**：旧接口直调不过预算；保留兼容时要在工具描述里明示，避免模型优先选旧工具。
8. **canvas_cli 的暴露方式**：已纳入 43，但直调 /api/agent/tools/canvas_cli 必然报 canvas_cli_not_expanded；MCP 适配层要按 server/agents/cli_spec.py 展开成内层工具再调用，或只暴露内层工具、不暴露这个元工具。
9. **错误码映射**：NOVAI 的 code（invalid_args / node_not_found / image_budget_exhausted / budget_required …）如何映射到 MCP isError + structuredContent。
10. **计数持久化**：MCP 会话重启后 used 是否保留；建议按 canvas 落盘，避免重启清零绕过。
11. **运行时目录差异**：43 = 34 基础 + canvas_cli + 6 个读工具（受 _agent_v2_read_tools_enabled() 开关控制）+ 2 个 Photoshop 工具；读工具关闭时是 37。目录还可能追加联网工具与 mcp__*，数量不恒等于 43，过滤必须用 allowlist。
12. **Photoshop 桥接可用性**：photoshop_open_node / photoshop_fetch_node 需要本机 Photoshop 桥接就绪；MCP 是否默认暴露、失败时如何降级，待定。
