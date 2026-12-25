# -*- coding: utf-8 -*-
"""引擎模式的工具定义瘦身（第二十四轮 A2 / B）。

只改「画布助手引擎」看到的 tools/list：MCP 子进程带 NOVAI_CODEX_TOKEN 才算引擎模式。
后端 /api/agent/tools 的目录原文一个字不动（界面、旧客户端、对外 MCP 都还按原样），
这里按工具名做三件事：

1. 名字映射到具体精简函数：canvas_action / edit_timeline / canvas_cli / create_node /
   generate_video / analyze_video / batch_generate / depth_capture / install_skill /
   run_generation / generate_image 换成精简描述；其它工具原样转发。不全局删词，
   「必须 / 不要 / 会报错」这类硬约束逐条保留（见各函数的注释）。
2. 去掉每条的「花 / 不花生成额度」后缀（改为 prompt.py 的 baseInstructions 里一句统一说明）。
3. canvas_id 不再带当前画布 id / default：id 由引擎在本次用户消息里注入
   （见 server_tools._schema_with_canvas 的 slim 分支）。

B 部分：LEGACY_ALIAS_TOOLS 是关掉的 legacy 别名（9 个候选里关 7 个；get_canvas / list_canvases
因为主脑、prompt 与内置技能包在用而保留），只在引擎 tools/list 里过滤，
call_agent_tool / dispatch 仍能按旧名字分发（兼容）。

Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import re
from typing import Dict, Optional

# canvas_id 在引擎 schema 里的统一说明：不再写当前画布 id，也不写 default。
CANVAS_ID_HINT = "画布 id（不传就用当前画布）"

# 关掉的 legacy 别名（只在引擎 tools/list 里过滤，dispatch 仍按旧名字分发）。
# 9 个候选里关这 7 个：旧 7 个 MCP 工具，同名能力由 create_node / canvas_action / canvas_cli 覆盖。
# 保留的两个（不在名单里，所以引擎照旧声明）：
#   get_canvas   —— 多 agent 主脑（brain_tools.TOOL_NAMES）只有 get_canvas + read_node 两个读工具，
#                   prompt.py 的「整理 / 排版」段也点名要用它；关掉主脑读不了画布。
#   list_canvases —— 内置技能包 novai-fashion-studio 的 SKILL.md 第 9 节让模型用它列画布；
#                   关掉技能里的步骤会直接调空。
# 要关这两个得先改技能包 / 主脑读工具（不在本轮范围），见第二十四轮报告。
LEGACY_ALIAS_TOOLS = frozenset({
    "shotpad_canvas_list",
    "shotpad_canvas_get",
    "shotpad_canvas_create",
    "shotpad_node_create",
    "shotpad_node_update",
    "shotpad_node_delete",
    "shotpad_image_generate",
})

# 「花 / 不花生成额度」后缀：动态工具的 _cost_line 与静态工具描述末尾都是这几种写法。
_COST_SUFFIX_RE = re.compile(r"\s*[（(]?(?:不花生成额度|不花额度|花生成额度)\s*[）)]?。?\s*$")


def strip_cost_suffix(text: str) -> str:
    """删掉描述末尾的费用后缀（只删这一种后缀，不动正文）。"""
    raw = str(text or "")
    cleaned = _COST_SUFFIX_RE.sub("", raw).rstrip()
    return cleaned or raw


def canvas_action(description: str = "") -> str:
    """画布组件描述：删「什么时候用」整段与逐条参数枚举，保留参数硬规则。

    保留的硬约束（服务端会拒或做错）：whitemodel.tier、outpaint.ratio、split.cols/rows、
    cutout_batch 一次给全 + 不要先 cutout 再 export_nodes、视频动作 params 不能为空。
    """
    return (
        "使用画布上的组件（智能画布 BEAT）：action 必填、参数全放 params，各动作的参数见 params 属性。"
        "结果落成新节点并从原图连线，原节点不动。\n"
        "硬规则：whitemodel 必须写 params.tier（clear 清空商品只留场景 / blockout 产品白模 / "
        "mannequin 人物人台；不传会按 blockout 做，做错）；outpaint 扩成竖版必须写 params.ratio=\"9:16\""
        "（不传就四周各扩 25%，做不出竖版），不要用 generate_image 重画；split 必须写 params.cols / "
        "params.rows（不传会被拒），结果是画布上的图片节点；erase / redraw 必须给 params.region；"
        "视频动作 params 不能为空——video_replace 要 target+replacement，video_extend 要 direction+note。\n"
        "一次抠 5 张以上只调一次 cutout_batch：node_ids 一次给全（1–50），folder 不用传"
        "（默认导出到授权文件夹/白底导出），完成后不要再调 export_nodes，也不要一张张 cutout。"
    )


def edit_timeline(description: str = "") -> str:
    """剪辑时间线描述：删与 schema enum 重复的 op 清单和字段名，保留行为语义与参数取值范围。"""
    return (
        "查看画布上的剪辑时间线，并把它要的改动算成建议（不花额度，不会直接改片子）。"
        "ops 按顺序执行，字段见 schema；改之前先 list。取值要点："
        "split 的 at 是时间线秒数；trim 的 in/out 是素材里的秒数；move 在画面 / 音频轨是第 to 位、"
        "画中画 / 字幕用 start；transition 的 kind=none|fade|dissolve|wipe|slide|zoom；volume 0–2；"
        "speed 0.25–4；color 的 b/c/s 是百分比（100=原样）；duck 的 level 0–1（1 关闭）把配乐压低；"
        "format 的 preset=douyin|xiaohongshu|bilibili|square|4k，或直接给 ratio + res。\n"
        "clip 用片段 id 或 video:2 / audio:1 / overlay:1 / subtitle:3（从 1 开始按时间顺序）。"
        "序号一律按这次调用开始时的画布解析成片段 id 再落库（同一调用里前面的切开 / 删除不会改后面的序号）。\n"
        "**这个工具不会直接改片子**：每次调用只把「应用后的时间线」算成建议，挂到时间线节点的「建议」轨，"
        "等用户在时间线里点 ✓ 才真正生效。同一条时间线上最多只有一条待确认的助手建议：已经有建议时再调用"
        "不新增卡片，这次 ops 会并进去、从原始片段重放全部累积操作（存的是解析后的片段 id，重放不依赖序号），"
        "用户点一次 ✓ 落地整轮改动。\n"
        "返回的 clips 是画布上当前（还没应用）的片段；message 会说明这次是新建还是合并了建议。"
        "跟用户说「已在建议轨生成建议，点 ✓ 才会应用」，不要说「已剪好 / 已修改」。"
    )


def canvas_cli(description: str = "") -> str:
    """命令表描述：删 28 条命令清单（schema enum 已有），保留写命令确认与 4 条跑不了的限制。"""
    return (
        "用一条命令操作画布：command 取自 schema 的命令 enum，args 是该命令的参数（字段见 schema）。"
        "只读命令直接执行；写命令（新建 / 修改 / 删除 / 生成 / 导出类）需要用户确认后才会执行。\n"
        "当前环境跑不了的 4 条命令（对应工具没装在这里）：file.image_generate、report.write_html、"
        "table.read、xlsx.write。"
    )


def create_node(description: str = "") -> str:
    """建节点描述：删 rows / inputs / settings 与 properties.description 重复的说明（行列上限只在 schema）。"""
    return (
        "在画布上新建节点。type：prompt=提示词节点（正文写 prompt）、image / video=图片 / 视频生成节点、"
        "text=纯文本节点、table=多维表格、batch=批量生成（inputs 必须包含一个多维表格节点）、"
        "audio=音频（仅 BEAT：默认配音，settings.kind=音乐 时生成整段配乐）、timeline=剪辑时间线"
        "（仅 BEAT：video_nodes 放镜头、audio_nodes 对齐配音、subtitles 对齐字幕、export 自动导出成片；"
        "music 和 audio_nodes 不能同时给）。rows / columns / inputs / settings / input_modes / url 的字段与上限"
        "见 schema 属性说明。inputs 填上游节点 ID 时会同时连好线（系统校验类型与方向），不用再单独 connect_nodes；"
        "不填 x/y 时自动放在上游右侧、不和已有节点重叠；已经有现成素材时填 url，直接把素材落成节点、不发起生成。"
        "返回 node_id，后续步骤用 {stepN.node_id} 引用。"
    )


def generate_image(description: str = "") -> str:
    """出图描述压到两句：建管线 + 立即生成 + 返回值。"""
    return (
        "一句话出图：建「提示词节点 → 图片节点」并连线，立即发起真实图片生成任务，"
        "出图后结果自动落到图片节点。返回 node_id、prompt_node_id、task_id；参数与参考图写法见 schema。"
    )


def generate_video(description: str = "") -> str:
    """出视频描述压到两句，保留时长决策、动作迁移、原声合流三条硬口径。"""
    return (
        "一句话生成视频：建「提示词节点 → 视频节点」并连线，立即发起真实视频生成任务，"
        "完成后结果落到视频节点。返回 node_id、prompt_node_id、task_id；参数写法见 schema。\n"
        "动作迁移（让照片 / 角色图按参考视频的动作表演）用 motion_transfer=true，reference_video 必须是 "
        "depth_capture 产出的深度视频。时长：参考视频 ≤15 秒就在一段里做，不要拆分镜；>15 秒必须先让用户二选一"
        "（换支持 30 秒的模型整条做 / 按原片硬切点分镜），>30 秒只能分镜，别自己决定。"
        "参考视频带音轨时后端会自动把原声合流回成片。"
    )


def analyze_video(description: str = "") -> str:
    """读视频描述压到两句，保留抽帧区间 / 口播 / clip 2–15 秒三条硬口径。"""
    return (
        "读懂一个参考视频（只读、不改画布）：在指定区间均匀抽 4–24 帧，拼成带「#序号 时间」标注的关键帧"
        "网格图，同时转写口播并按句带 [mm:ss]。返回时长、分辨率 / 画幅、硬切点 cuts、每帧地址、"
        "首帧 / 尾帧和口播；clip=true 时把 start–end 这段（2–15 秒，超过 15 秒会失败；读全片时不要带 clip）"
        "截成 clip_url 当 reference_video。视频复刻 / 拆解先用它读全片，再缩小到某一段，不要只看封面帧就下结论。"
    )


def batch_generate(description: str = "") -> str:
    """批量描述压到两句：必须用它（不要拆多次 generate_image）+ rows 写法看 schema。"""
    return (
        "批量生成：一步建好「多维表格 → 批量生成」并逐行出图 / 出视频（一行 = 一次生成）。"
        "用户提到表格 / 批量 / 每行一张 / 一组不同版本 / N 个不同场景或文案时必须用它，不要拆成多次 generate_image。"
        "rows / columns / common_prompt / inputs / settings 的写法与上限见 schema；BEAT 上建的是"
        "「表格节点 + 表格下游的图片 / 视频节点」，建完可以先 review_table 复查；media=video 时逐行出视频；"
        "run=false 只建不跑。"
    )


def depth_capture(description: str = "") -> str:
    """深度捕捉描述压到两句，保留「只吃画布里的本地视频」与失效场景。"""
    return (
        "本机深度动作捕捉：把画布上的本地视频逐帧转成灰度深度通道视频（越近越亮），本地推理、不上传；"
        "用于动作迁移 / 运镜复刻（动作和空间看深度，外观由参考图决定，不要把灰度外观继承到成片）。"
        "check_only=true 只查本机能不能用。限制：只接受画布里的本地视频（上传或生成的视频节点），"
        "不接受外部路径；深度里仍保留原物体轮廓，平面内容（画 / 文字 / 屏幕）是一片平灰，暗片整体偏暗，"
        "快切和粒子转场处深度是糊的。返回的 depth_url 可直接当 generate_video 的 reference_video。"
    )


def install_skill(description: str = "") -> str:
    """装技能描述压到两句，保留「第一次只回确认、用户同意后带 confirm=true」的两次调用。"""
    return (
        "从 RedSkill 技能名（redskill:<名>）、任意 HTTPS 的 SKILL.md 直链或 GitHub 仓库地址下载、校验并"
        "安装技能，成功后立即加载技能手册。只读取文本，不执行仓库脚本 / git clone / 终端命令；"
        "内网 / 保留地址和重定向到这些地址的链接会被拒绝，正文上限 1MB；有多个 SKILL.md 时用 path 指定，"
        "ref 可指定分支或标签，overwrite=true 才允许覆盖已有技能。安装前必须让用户确认："
        "第一次调用只回确认提示，用户同意后再带 confirm=true 调用。"
    )


def run_generation(description: str = "") -> str:
    """重新运行描述压到两句，保留 exclude_self_refs 的语义（改图 vs 再来一张）。"""
    return (
        "运行（或重新生成）一个已有的图片 / 视频节点，和用户点节点上的「运行」一样：提示词=上游提示词节点+"
        "节点自身提示词，参考图=节点已有的图+上游图片节点（exclude_self_refs=true 时不带节点自己的旧图），"
        "参数=节点的生成参数。节点已经有结果时会在右侧新开一个结果节点、原图保留；settings 会先写进节点再运行。"
        "返回 node_id 与 task_id。"
    )


SLIM_DESCRIPTIONS: Dict[str, object] = {
    "canvas_action": canvas_action,
    "edit_timeline": edit_timeline,
    "canvas_cli": canvas_cli,
    "create_node": create_node,
    "generate_image": generate_image,
    "generate_video": generate_video,
    "analyze_video": analyze_video,
    "batch_generate": batch_generate,
    "depth_capture": depth_capture,
    "install_skill": install_skill,
    "run_generation": run_generation,
}


def slim_description(tool_name: str, description: str) -> str:
    """按工具名取精简描述；不在名单里的工具原样返回（不截断、不删词）。"""
    slimmer = SLIM_DESCRIPTIONS.get(str(tool_name or "").strip())
    if slimmer is None:
        return str(description or "")
    return slimmer(str(description or ""))
