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
# Codex：不设 NOVAI_AGENT_ENGINE（默认引擎）
NOVAI_PORT=3921 NOVAI_DATA_DIR=/tmp/novai-eval-codex python3 main.py

# legacy：强制内置引擎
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
- **legacy 积分离线补算**：legacy 不发 `budget_usage`，但 `step_start` 里有工具名和参数。用
  `--credits-from-events <报告目录>` 读 `events/*.json`，按
  `server/agent_engine/budget.py:estimate_credits` 累加，补 `credits_estimated` / `credits` /
  `credits_source` 字段并重写 `report.json` / `report.md`；不跑模型、不改原始事件。
  注意 `PAID_CANVAS_ACTIONS` 目前只认 `model` / `video` / `parse_storyboard`，`canvas_action` 的
  实际动作名（angle / whitemodel / …）按该函数会估为 0，这是引擎函数现有映射，不是评测漏算。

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
| `asks` | 有没有先反问用户（回复里有问答卡或问号） |
| `tools_any` / `tools_all` / `tools_none` | 用了其中之一 / 全部用了 / 一个都没用 |
| `actions` | `canvas_action` 的组件，`params` 是子集匹配，`min` 是至少几次 |
| `actions_any` | 组件里命中其一即可 |
| `new_nodes` | 新节点：`kind`、`min`，可加 `from`（从哪个节点连过来）、`prompt_any`（提示词含其一）、`mode`（视频生成方式，画布里存中文，如「视频编辑」） |
| `new_nodes_max` | 新节点最多几个（问答类用例写 0） |
| `max_rounds` | 最多几轮 |
| `reply_any` | 回复里提到其一 |
| `generations_min` | 计划的生成次数至少多少（批量用例用） |

加用例后跑 `python -m pytest tests/test_agent_eval.py`，会校验用例文件（检查名写错、素材名写错、focus 指向不存在的节点都会报出来）。

## 两份报告合成对比

```bash
python tools/agent_eval/compare_engines.py \
    --codex tools/agent_eval/reports/<时间>-codex/report.json \
    --legacy tools/agent_eval/reports/<时间>-legacy/report.json \
    --out docs/交付三-2-B-评测-1128.md
```

只读报告，生成「引擎 × 通过率 / 平均工具调用 / 平均耗时 / 积分」总表、逐条明细、失败检查与口径说明。
