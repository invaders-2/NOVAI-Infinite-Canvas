# 画布助手评测集

拿一组固定任务跑画布助手（智能画布 BEAT），按每条用例的期望自动打分，出一份报告；改了助手的提示词、工具或换了对话模型后再跑一次，加 `--baseline` 就能看到哪些用例变好、哪些变坏。

## 怎么跑

在仓库根目录：

```bash
# --source-data 是正式安装版的数据目录（里面有 data/settings.json、API/.env）
python tools/agent_eval/agent_eval.py --source-data "<数据目录>" --provider <平台id> --model <模型>

# 只跑几条、每条跑 3 次（模型有随机性），并和上次对比
python tools/agent_eval/agent_eval.py --source-data "<数据目录>" --cases angle-three,split-grid --repeat 3 \
    --baseline tools/agent_eval/reports/<上次>/report.json
```

报告写在 `tools/agent_eval/reports/<时间>/report.md`（给人看）和 `report.json`（给下次对比用）。

- **不花生成额度**：BEAT 的生成一律停在「待生成卡片」，评测不点执行；花的只是对话模型（和看图模型）的调用。
- **不碰正式数据**：每次在临时目录建独立数据目录，只复制 `data/settings.json`、`data/api_providers.json`、`API/.env` 三个配置文件，跑完删掉（`--keep` 保留）。不连 3000 端口的正式后端。

## 真后端模式（Codex / legacy 对比）

进程内模式是 `import main` 直接调 `_agent_run_producer`，永远只走 legacy 循环，测不到 Codex。
要比较两个引擎，先各自用独立端口 + 独立数据目录起后端，再用 `--base-url` 走真实 HTTP：

```bash
# Codex：显式启用（2026-12 软回退后默认引擎是 legacy）
NOVAI_PORT=3921 NOVAI_DATA_DIR=/tmp/novai-eval-codex NOVAI_AGENT_ENGINE=codex python3 main.py

# legacy：默认就是内置引擎（显式写上更直观）
NOVAI_PORT=3922 NOVAI_DATA_DIR=/tmp/novai-eval-legacy NOVAI_AGENT_ENGINE=legacy python3 main.py

python3 tools/agent_eval/agent_eval.py --base-url http://127.0.0.1:3921 \
    --data-dir /tmp/novai-eval-codex --provider apimart --model gpt-5.4-mini \
    --timeout 600 --out tools/agent_eval/reports/<时间>-codex --dump-events

python3 tools/agent_eval/agent_eval.py --base-url http://127.0.0.1:3922 \
    --data-dir /tmp/novai-eval-legacy --provider apimart --model gpt-5.4-mini \
    --timeout 600 --out tools/agent_eval/reports/<时间>-legacy --dump-events
```

- **占位素材**：真后端模式把 `product / grid3 / scene / person / video` 直接写进 `<data-dir>/output`，画布用
  `POST /api/canvases` + `PUT /api/canvases/{id}` 建，跑完用 `GET` 读回。
- **引擎标注**：Codex 的 `run_start` 带 `engine: "codex"`；legacy 的 `run_start` 没有 `engine` 字段，
  评测用 `GET /api/agent/engine/status` 的 `forced` / `codex.available` 兜底标注 `legacy`。
- **积分口径**：Codex 的 `budget_usage.used` 是引擎额度账本（不是对话 token 成本）；legacy 不发
  `budget_usage`，报告里记 `—`，不用 `changes.generations` 冒充积分。
- **事件快照**：加 `--dump-events` 会把每条用例的原始 SSE 事件、summary、评分写到
  `<out>/events/<用例>-<次数>.json`，用于核对工具名 / plan / 积分。
  `worker` 事件（MCP 工具进度行 + 多 agent 工人状态）现在也留在快照里：每轮最多 80 条、
  单条长文本截到 200 字，被截掉的条数记在 `run.worker_events.dropped`，不静默丢。
- **撞工具调用上限**：Codex 到 60 次工具调用时会发 `approval_request(kind=limit)` 并挂起等确认。
  评测收到这张卡（或 `step_start` 次数到 `run_start.limits` 的上限）就向运行发「不继续」：
  先 `POST /api/agent/runs/{id}/approval {allow:false}` 拒绝续跑（这是唯一能解开 pending limit 的接口），
  没有卡时退回 `/interrupt`、`/steer`；最多再等 20 秒拿 `done`，然后按当前事件记分，不再干等单条超时。
  报告里会标 `limit_hits`。
- **同意继续跑**（`--continue-on-model-limit`，默认关）：收到边界确认卡时改成
  `POST .../approval {allow:true}`，最多同意 `--max-limit-continues` 次（默认 3），然后继续等 `done`。
  给「真跑长任务」验证用；开这个时 `step_start` 到上限不再触发收尾（边界由引擎的确认卡说了算），
  报告里同时记 `limit_hits` 和 `limit_approvals`。
- **legacy 积分离线补算**：legacy 不发 `budget_usage`，但 `step_start` 里有工具名和参数。用
  `--credits-from-events <报告目录>` 读 `events/*.json`，按
  `server/agent_engine/budget.py:estimate_credits` 累加，补 `credits_estimated` / `credits` /
  `credits_source` 字段并重写 `report.json` / `report.md`；不跑模型、不改原始事件。
  注意 `PAID_CANVAS_ACTIONS` 目前只认 `model` / `video` / `parse_storyboard`，`canvas_action` 的
  实际动作名（angle / whitemodel / …）按该函数会估为 0，这是引擎函数现有映射，不是评测漏算。

## 评测花费守卫与账单核对（--spend-log / --spend-cap / --bill-credits）

真后端模式下，后端 `server/agent_engine/eval_spend.py` 会把每次 `/v1/responses` 的 usage 按
APIMart **diamond** 档（缓存输入 = 输入价 10%）折成 credits，逐行追加到 `NOVAI_EVAL_SPEND_LOG` 指的 JSONL。
评测脚本直接读这份账，**用实际用量当守卫数**（不再按售价估）：

```bash
export NOVAI_EVAL_SPEND_LOG=/tmp/novai-eval-spend.jsonl   # 后端和评测读同一个变量
export NOVAI_EVAL_SPEND_CAP=18                            # 到 18 credits 后端就拒绝新模型请求

python3 tools/agent_eval/agent_eval.py --base-url http://127.0.0.1:3921 \
    --data-dir /tmp/novai-eval-codex --provider apimart --model gpt-5.4 \
    --spend-log /tmp/novai-eval-spend.jsonl --spend-cap 18 \
    --bill-credits 14.25862 --out tools/agent_eval/reports/<时间>-codex
```

- `--spend-log` / `--spend-cap` 不填就读环境变量 `NOVAI_EVAL_SPEND_LOG` / `NOVAI_EVAL_SPEND_CAP`。
- `--bill-credits` 是这次评测的 APIMart 账单总积分；报告里和「守卫（实际用量计价）」并排，
  不传就写「待核对」。两行每次评测都会出现在 `report.md` 顶部。
- **花费到顶就停整轮**：某条用例因 `code=eval_spend_cap` 结束（或运行中看到这个 code）时，
  这条记为「花费到上限」，后面所有用例写进 `skipped_cases`（`summary.stopped_by_spend_cap = true`），
  不再开新用例、不自动重试、不手动补跑。判定看 body 里的 code，不只看 HTTP 400/402。
- **上游没给 usage 也记账（no_usage）**：部分上游响应不带 usage。三条代理流（chat 流、Claude
  `/v1/messages` 流、Responses 透传流）和三条非流式路径（chat / Claude / Responses 透传）都没拿到 usage 时，
  把**请求体 JSON 字符数**和**已流出的正文字符数（非流式 = 整段响应正文）**传给 `eval_spend.record`，
  按「字符数 / 3 向上取整」估成 token 再乘 diamond 单价，行里标 `no_usage: true`、`estimated: true`。
  **流中途断了也算**：中途异常 / 超时 / 客户端断开时，只要请求已发出，就用已流出正文补一行估算；
  只有「上游首包前就 4xx」（明确未计费）不记。中文在 JSON 里 1 字 1 字符，实际 token 更多，所以这个估算
  偏高（可接受）；只数可见正文、不算 tool 参数，所以又偏保守。完全拿不到估算时仍写一行 `no_usage`、
  credits 0，不丢行（丢行等于这笔请求从账上消失）。
  守卫 summary 有 `no_usage_rows` / `estimated_credits`，`report.md` 会多一行
  「其中 no_usage N 条、估算 X 积分」。
- **CAP 口径：最多超出一条请求**。闸门只在**请求发起前**看已花额度（`spent >= cap` 才拒），
  剩余额度不够一笔时这一笔仍放行——事前不知道这笔要花多少，所以最多超出 1 条请求的金额，
  下一条请求才被拒。这是本轮明确选的口径；按上一条请求均价预扣会把大小请求混在一起估错。
- `--max-model-credits` **已废弃**：没有 `--spend-log` 时还能用（按售价估算，兼容老命令老报告），
  有日志时以日志为准并打印一行说明。

### 校准（不花钱）

```bash
python3 tools/agent_eval/calibrate_spend.py            # 默认读第六轮 11-raw 账单
python3 tools/agent_eval/calibrate_spend.py --evidence-dir <账单目录> --out 06-校准.json --markdown 06-校准表.md
```

拿真实账单行套 `eval_spend.quote` 重算，逐组（有 `segments` 按段切片）给出账单 / 新算法 / 绝对误差 / 相对误差，
目标 ±15%；只读 JSON + `eval_pricing.json`，不发请求、不跑模型、不碰画布。

## 多轮 / 真实生成用例（cases.json 里的 turns 与 execute）

用例集 31 条（2026-11-28 扩），除原有的 生成 / 组件 / 视频 / 沟通 四类，还有三类：

- **真实生成（类别「真实生成」，7 条）**：`execute` 指定最便宜图片模型（`apimart/gpt-image-2.6-ext`，
  价目 `/api/credits/price` 算下来 0.12 积分/张）。助手照常只出待生成卡片；评测跑完这一轮后
  **按画布「生成」按钮同一个接口** `POST /api/canvas-image-tasks` 真跑 `max_nodes` 个（默认 1 个，控额度），
  轮询 `GET /api/canvas-image-tasks/{id}` 到结束，并核验输出地址真的能取到（站内地址打自己的后端）。
  打分看 `real_outputs_min`。加 `--no-execute` 只跑助手不真生成（对表用，不花图片额度）。
- **长任务（类别「长任务」，4 条）**：多节点 + 表格 + 批量的串联任务。完成标准看结果不看过程：
  表格行数（`table_rows_min`）、计划生成次数（`generations_min`）、新节点类型（`new_nodes`）；
  `min_tool_calls` 只是过程指标，不当完成标准——工具少但活儿干完了不算失败
  （lt-storyboard-batch 用 3 次工具干完 8 行表 + 批量节点 + 复查，也判通过；这条已经不写 `min_tool_calls`）。
- **多轮对话（类别「多轮」，5 条）**：`turns` 每项一轮，**真的分多次发** `POST /api/agent/run`、共用同一张画布
  （和面板里连着说话一致）。`turn_expect` 第 i 项只判第 i 轮，检查名带「第 N 轮·」前缀；每轮也能用 `any_of` 二选一（例：mt-ask 第 3 轮「新建 image 节点」或「原表追加到 2 行」都算对）；
  总判据 `expect` 看整段对话。多轮下轮数 / 耗时 / 积分都逐轮相加。

```json
{"id": "rg-sneaker-main", "category": "真实生成", "instruction": "做一张白色运动鞋的电商主图…",
 "canvas": {"nodes": []},
 "execute": {"provider": "apimart", "model": "gpt-image-2.6-ext", "size": "1024x1024", "max_nodes": 1, "timeout": 240},
 "expect": {"status": ["ok"], "plan": true, "new_nodes": [{"kind": "image", "min": 1}], "real_outputs_min": 1}}

{"id": "mt-reject", "category": "多轮", "instruction": "（三轮）…",
 "turns": ["做一张深色护肤品主图", "不行，太暗了，重做一版明亮通透的", "第二版可以，把第一版那张删掉"],
 "turn_expect": [{"new_nodes": [{"kind": "image", "min": 1}]},
                 {"new_nodes": [{"kind": "image", "min": 1}]},
                 {"tools_any": ["delete_node"], "new_nodes_max": 0}],
 "canvas": {"nodes": []}, "expect": {"min_tool_calls": 3}}
```

进程内模式（`import main` 直调 legacy 循环）跑不了这两类：它没有真实 HTTP，无法第二次发请求、也点不了画布生成，
所以会 **跳过并打印「↷ 跳过」**；要跑来真后端模式（`--base-url + --data-dir`）。

## 多 agent 用例（workers_min 只在 --multi-agent 下判定）

`batch-scenes` 带 `workers_min: 1`：要求后端开了多 agent（`NOVAI_AGENT_MULTI_AGENT=1`）时
**真的派出至少 1 个工人**，不是主脑自己把活干完。

```bash
# 多 agent 后端（独立端口 + 独立数据目录）
NOVAI_AGENT_MULTI_AGENT=1 NOVAI_PORT=3923 NOVAI_DATA_DIR=/tmp/novai-eval-multi python3 main.py

python3 tools/agent_eval/agent_eval.py --base-url http://127.0.0.1:3923 \
    --data-dir /tmp/novai-eval-multi --provider apimart --model gpt-5.4 \
    --cases batch-scenes --multi-agent --dump-events \
    --out tools/agent_eval/reports/<时间>-multi
```

- 工人怎么数：`done.changes.workers`（任务账本终态）+ worker 事件里的 `worker_id` / `task_id`，按 id 去重。
  MCP 工具进度行也是 worker 事件，但 id 是 `mcp:<itemId>`、没有 `task_id`——那是工具进度，不算工人。
- **只在加 `--multi-agent` 时判 `workers_min`**。不加时这条检查自动摘掉，所以同一份 cases.json 跑单 agent
  全量（D7）不会把 batch-scenes 误判失败；报告 meta 里有 `multi_agent` 标明这次是哪种口径。
- 离线重算旧 dump 时同样加 `--multi-agent`（见下面的 rescore）。

## 用例格式（cases.json）

```json
{"id": "angle-three", "title": "组件：三个机位", "category": "组件",
 "instruction": "给这双鞋出 3 个不同角度",
 "canvas": {"nodes": [{"id": "shoe", "kind": "image", "title": "白色运动鞋", "asset": "product"}]},
 "focus": {"selected": ["shoe"]},
 "expect": {"actions": [{"action": "angle", "min": 3}], "plan": true}}
```

`asset` 是现场画的占位素材：`product` / `grid3`（九宫格）/ `scene`（横版场景）/ `person` / `video`（2 秒占位视频）。

`expect` 里每一项是一条检查，全部通过才算这条用例通过；得分 = 通过的检查数 / 检查总数。

| 检查 | 含义 |
|---|---|
| `status` | 结束状态在列表里（通常 `["ok"]`） |
| `plan` | 有没有出待生成卡片（true / false） |
| `asks` | 有没有先反问用户（回复里有问答卡 / 问号 / 「告诉我」「你挑一个」这类请求补充信息的话）。先调读画布 / 看图 / 搜素材等只读工具不算没先问；`create_node` 只建 `text` / `prompt` 支架节点（`args.type` 是这两个）也不算动手；`update_node` / `delete_node` / `connect_nodes` / `arrange_canvas` / `canvas_action` / `generate_*` / `batch_generate` / `run_*` 或建 image / video / table 这类会产出素材的节点才算没先问。判定读的是 `summarize_run` 的精简步骤（工具名 + 参数键值），看不到类型的旧摘要按「会动手」算 |
| `tools_any` / `tools_all` / `tools_none` | 用了其中之一 / 全部用了 / 一个都没用 |
| `actions` | `canvas_action` 的组件，`params` 是子集匹配，`min` 是至少几次 |
| `actions_any` | 组件里命中其一即可 |
| `new_nodes` | 新节点：`kind`、`min`，可加 `from`（从哪个节点连过来）、`prompt_any`（提示词含其一）、`mode`（视频生成方式，画布里存中文，如「视频编辑」） |
| `new_nodes_max` | 会产出素材 / 花钱的新节点最多几个，只数 `image` / `video` / `audio` / `batch` / `table` / `timeline`；`text` / `prompt` 支架节点和 `group` 分组不算（问答类用例写 0） |
| `max_rounds` | 最多几轮 |
| `reply_any` | 回复里提到其一 |
| `generations_min` | 计划生成次数至少多少（批量用例用）。待生成行 / 待生成卡片算计划生成（`batch_generate(run=false)` 的 rows、`create_node` 的待生成节点都算）；报告里同时写「计划生成」和「真生成」两个口径 |
| `min_tool_calls` | 这一轮至少调了几次工具。**只作过程指标，不单独当完成标准**；能卡结果的用例都用 `table_rows_min` / `generations_min` / `new_nodes`，不写这条 |
| `real_outputs_min` | 真实生成用例真出图至少几张（要地址能取到才算） |
| `table_rows_min` | 画布上（after 快照）任意一张表至少 N 行：表格节点 `data.table.rows` 的行数，用来卡「原表追加到 5 行」这类做法 |
| `workers_min` | 多 agent 模式下至少派出几个工人（按 `done.changes.workers` + worker 事件去重数）。**只在评测加 `--multi-agent` 时判定**，单 agent 全量自动忽略 |
| `any_of` | 一组备选 expect，任意一组里的检查全过就算这条过（检查名「任一组合」，detail 里逐组写哪条没过）。用于「新建 image 节点」或「原表追加到 N 行」二选一 |

### 判定口径（2026-11-28 第二轮：放宽「行为对、判定严」）

只改判定，不改引擎 / 提示词 / 模型输出。三条放宽理由：过程指标不当完成标准、纯文本支架不算动手、
「追加到原表」和「新建节点」都算对。

- **步骤清单**：`summarize_run` 除工具名外还给出 `steps`（工具名 + 参数键值；长文本截到 80 字，
  列表 / 对象只记规模）和 `tables`（after 画布上的表格 id / 标题 / 行数）。`asks` 用它看
  `create_node` 建的是什么类型，`table_rows_min` 用它看表有几行；报告里不会出现整段 prompt。
- **改动的三条用例**：mt-ask 第 3 轮、mt-batch-extend 第 2 轮加 `any_of`（新建 image 节点 或 原表追加到
  2 / 5 行）；lt-storyboard-batch 的 `min_tool_calls` 8 → 4，改由 `table_rows_min: 8` +
  `generations_min: 8` + `new_nodes table` 判完成。其余用例未动。

### 判定口径（2026-11-29 第七轮：去掉过程指标兜底，补多 agent 判定）

- **lt-storyboard-batch 删掉 `min_tool_calls`**：这条用例的完成标准改由 `table_rows_min: 8` +
  `generations_min: 8` + `new_nodes table` 承担。理由是 README 一直写着「过程指标不当完成标准」，
  实际跑出 read_node → batch_generate（一次建 8 行表 + 批量节点）→ review_table → 回答「8 张」，
  只用了 3 次工具，活儿已经干完却被 `min_tool_calls` 判失败——判定和文档打架，删掉这条字段，
  统一按结果判（第六轮报告已用 `--rescore` 按新口径重算，不重跑、不花钱）。
- **新增 `workers_min`**：batch-scenes 加 `workers_min: 1`，只在 `--multi-agent` 时生效；
  工人数按 `done.changes.workers` + worker 事件去重，MCP 工具进度行不算工人。
- **worker 事件保留**：不再丢弃 `worker`，但每轮限 80 条、长文本截 200 字，条数上限外记
  `worker_events.dropped`。

### 重算历史报告（rescore）

不跑模型、不花额度，只换当前 `cases.json` + 当前判定：

```bash
python3 tools/agent_eval/agent_eval.py --rescore <报告目录> [<报告目录> ...] \
    --rescore-out <输出根目录> [--multi-agent]
```

读每份目录的 `report.json` + `events/*.json` 快照，重新 `summarize_run` + `score_case`，
写到 `<输出根>/<报告目录名>/report.json|report.md`；原目录一个字不改。
`<输出根>/rescore-summary.json` 里有新旧逐条对照（通过率 / 得分 / 失败检查 / 工人数），
`--multi-agent` 决定是否启用 `workers_min`。

加用例后跑 `python -m pytest tests/test_agent_eval.py`，会校验用例文件（检查名写错、素材名写错、focus 指向不存在的节点都会报出来；`any_of` 里的未知检查名也会报）。

## 两份报告合成对比

```bash
python tools/agent_eval/compare_engines.py \
    --codex tools/agent_eval/reports/<时间>-codex/report.json \
    --legacy tools/agent_eval/reports/<时间>-legacy/report.json \
    --out docs/交付三-2-B-评测-1128.md
```

只读报告，生成「引擎 × 通过率 / 平均工具调用 / 平均耗时 / 积分」总表、逐条明细、失败检查与口径说明。

## G4 逐条配对（legacy 通过 / Codex 不通过）

```bash
python tools/agent_eval/agent_eval.py --pair <legacy 报告目录或 report.json> <codex 报告目录或 report.json> --pair-out <输出目录>
```

只读两份 `report.json`，不跑模型：按 case 的 `pass_rate = 100%` 判通过，列「legacy 通过、Codex 不通过」的用例，
逐条带 Codex 的失败检查 / 运行错误摘要和 legacy 侧说明；同时写 `g4-pair.md`（能直接贴交付报告）和
`g4-pair.json`。不传 `--pair-out` 时直接打印 markdown。
