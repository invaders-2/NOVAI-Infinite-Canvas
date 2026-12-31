# -*- coding: utf-8 -*-
"""画布助手「渐进式场景实战手册」按需注入（不撑爆基础提示词，命中场景才加载）。

四大高频 SaaS 场景各自独立成块：
1. commercial_retouch  商业生图 / 商品换品 / 局部精修 / 时尚 Lookbook
2. video_storyboard    视频分镜 / 动态短片 / 视频编辑
3. batch_table         多维表格批量生成
4. poster_typography   海报排版 / 画面内文字设计

只做纯函数匹配与文本拼装：无外部依赖、无 IO、可单测。
Python 3.9 约束：注解用 Optional/Dict/List，禁止 X | Y 联合写法。
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, Tuple

PLAYBOOK_COMMERCIAL = "commercial_retouch"
PLAYBOOK_VIDEO = "video_storyboard"
PLAYBOOK_BATCH = "batch_table"
PLAYBOOK_POSTER = "poster_typography"

# 图像平台清单：技能正文写了旧清单（「即梦 / Midjourney」两选一）时以此为准。
IMAGE_PLATFORMS = ("Shotpad", "Midjourney", "GPT（图像）", "Gemini（图像）", "Nano Banana Pro")

SKILL_PLATFORM_NOTE = (
    "【平台清单（引擎口径，优先于技能正文）】目标平台固定这五个：Shotpad / Midjourney / GPT（图像）/ "
    "Gemini（图像）/ Nano Banana Pro。技能正文只写了两个平台时，问答卡照样给这五个、"
    "不要只给两个；用户已经点名的平台不要再问。写法：Shotpad 用中文自然语言提示词；"
    "Midjourney 用英文提示词 + --ar / --no 参数；GPT（图像）/ Gemini（图像）/ Nano Banana Pro 用自然语言、"
    "不写 MJ 参数；Nano Banana Pro 要出画面文字时把文字原文写进提示词。"
)

# 按场景高信号词匹配（避免泛用词导致闲聊/普通问候误触发）
_PATTERNS = (
    (
        PLAYBOOK_COMMERCIAL,
        re.compile(
            r"精修|换品|换鞋|换衣服|换背景|白底图|静物图|主图|详情页|lookbook|大片|模特图|穿搭|"
            r"麂皮|皮革|鞋底|鞋带|鞋舌|鞋垫|鼓包|锯齿|毛躁|发糊|模糊|偏色|发黄|发绿|脏|去脏|"
            r"地板|墙面|墙缝|去水印|去字|细节没|没处理好|穿帮|不够干净|蝴蝶结|喷码|logo|材质|质感",
            re.IGNORECASE,
        ),
    ),
    (
        PLAYBOOK_VIDEO,
        re.compile(
            r"分镜|视频|短片|广告片|运镜|转场|镜头|首尾帧|延长视频|视频替换|配音|口播|剪辑|时间线|storyboard",
            re.IGNORECASE,
        ),
    ),
    (
        PLAYBOOK_BATCH,
        re.compile(
            r"批量|多维表格|表格生成|batch|逐行|套图批量|按表",
            re.IGNORECASE,
        ),
    ),
    (
        PLAYBOOK_POSTER,
        re.compile(
            r"海报|主视觉|kv|封面图|banner|标题字|文案排版|字体|促销图|活动页|小红书封面|电商海报|卖点条",
            re.IGNORECASE,
        ),
    ),
)

_PLAYBOOK_BODIES = {
    PLAYBOOK_COMMERCIAL: (
        "### 场景手册 · 商业生图 / 换品 / 局部精修 / Lookbook\n"
        "1. **并行拆商品与现场 DNA（提速一半）**：动手前在同一轮**并行调用 2 个 view_image(crop={x,y,w,h})** 同时 100% 放大待修区与实拍参考对应区（最多 1～2 轮看图即动手，不要串行 4～6 轮），"
        "拆出材质分区（光面皮/细麂皮/金属/织物）、结构特征（缝线、底纹、鞋带穿法、Logo 位置与明暗对比）以及用户调色风格。\n"
        "2. **先强改、后精锁三段式提示词 + 避审核误杀 + 避红圈只擦线**：\n"
        "   - **改动放最前、写透结构替换**：第 1 句必须直奔具体重绘动作（例如：彻底抹除红框线以及红框内部那个多余的竖向米白皮环，在原位重绘两根横向交叉穿过鞋眼的米白色扁平棉鞋带并露出浅米白皮革鞋舌；或将水泥墙面所有孔洞、黑黄水渍、墙角枯叶及地面石板深色污渍彻底清理重绘为均匀干净的浅灰微水泥与洁净浅灰石板地）；锁定不变项精简放在后半段（≤30% 篇幅），绝不在开头连写大段「完全不变」把模型锁死成原图复印机。\n"
        "   - **小瑕疵精修不给 `redraw` 塞整品 `ref_node_id`**：`canvas_action(redraw)` 传 `ref_node_id` 会触发整品替换模板，仅适合整件换品；去红圈小瑕疵（多余皮环/鼓包）且需对照整品实拍图时，优先直接用 `generate_image`（两张图同时接入 `inputs`/`reference_urls`），并在提示词里明确区分「删除哪一个（如靠鞋头的多余皮环）」与「保留哪一个（如鞋带中段原有皮环）」。\n"
        "   - **「换品 + 大面积墙地彻底去脏」拆两步各用专长模型**：不要把换鞋和水泥墙/地板彻底净面塞进同一个 Nano Banana 3 节点（该模型换品极准但对墙地大面积去污偏保守）；拆成 Step1（精准换品，自动预选 Nano Banana 3）→ Step2（墙面地板彻底净面去脏，接在 Step1 下游自动预选 GPT-2.6 / Seedream）。\n"
        "   - **规避审核误杀**：商品外观用纯视觉材质/款式词替代易触发内容复核的简称/敏感词（如把「德训鞋」写成「复古T头浅灰麂皮拼接米白皮革低帮休闲板鞋」+ @{实拍参考}），既还原更准又不触发 prompt_needs_review。\n"
        "3. **防越改越糊（最多 2 代 + 保持 4K 规格）**：连续返工时优先从 1 代高清底图或用户调色原图分叉重出，避免在第 3/4 代压缩图上叠加修补；"
        "原图是 4K 商业图或用户要求 4K 时默认沿用 4K 分辨率（不要降档成 2K 或 768x1024），局部重绘继承原图画幅比例；"
        "不要给精细麂皮喂 400% 超近微距裁图或写「粗颗粒/粗糙砂粒」词，容易引发毛躁过锐。\n"
        "4. **局部放大自检闭环**：生成后必须结合 100% 局部放大与客观清晰度/分辨率体检核验改动区和原锁定区（鞋底边缘、鞋带扣、人脸、"
        "地板墙缝）；不达标就定位具体瑕疵换策略重做，绝不看缩略图就报完成。\n"
        "5. **非破坏性工作流**：每轮迭代新建下游节点（如 Step1 → Step2 → 【推荐】/【备选】）并连好上游线，不静默覆盖旧节点。"
    ),
    PLAYBOOK_VIDEO: (
        "### 场景手册 · 视频分镜与动态制作\n"
        "1. **先定结构再出镜**：复杂短片先拆镜（景别、主体动作、运镜、时长、音画衔接），锁定角色与场景参考节点（inputs 统一接入）。\n"
        "2. **组件优先于硬重生成**：替换视频中主体用 canvas_action(action=\"video_replace\")，续写/延长用 video_extend，"
        "重拍镜头用 video_retake，带齐非空 params；需要首尾帧衔接时先出高清静态关键帧并验收后再转视频。\n"
        "3. **抽帧验收**：视频生成后必须用 shotpad_task_wait + shotpad_view_media 核查关键帧的主体一致性、手指/商品畸变与穿帮，"
        "确认无明显跳变后再进剪辑时间线（edit_timeline）。"
    ),
    PLAYBOOK_BATCH: (
        "### 场景手册 · 多维表格批量出图\n"
        "1. **同规格合表、异规格拆表**：比例/画幅一致（如全是 3:4）放同一张表；主图 1:1 与详情页 3:4 规格不同必须拆成两张表分别 batch_generate。\n"
        "2. **每行提示词独立完整**：每一行 rows 都写清独立场景/卖点/构图与 @{素材ID} 引用，不要写「同上」「延续上一行」。\n"
        "3. **防整批翻车**：大批量任务在提示词与参考图输入对齐后再跑；如需验证风格/材质，优先先试跑 1～2 项抽检过关再扩全量。"
    ),
    PLAYBOOK_POSTER: (
        "### 场景手册 · 海报排版与画面文字\n"
        "1. **文字指令显性化**：把画面内所有文字原文用引号写进提示词，明确主标题/副标题/卖点条的层级、位置、字色对比与安全留白，避免塞字过满。\n"
        "2. **禁止项兜底**：明确声明「不要多余乱码、不要虚构英文水印、不要遮挡主体商品」。\n"
        "3. **逐字放大核验**：出图后必须用 shotpad_view_media(crop=...) 放大文字区逐字核对错别字、笔画粘连与断行，发现乱字立刻重做。"
    ),
}

_MODEL_GUIDE_MANAGED = (
    "### 模型专长分工与止损换模（当前自动/托管档可主动选模）\n"
    "- **真 4K 构图直出 / 局部精准微调 / 画面内文字**：优先 `gemini-nano-banana-3`（细节保真与 4K 清晰度稳，但对大面积场景去脏偏保守、鞋底易画三角锯齿）。\n"
    "- **材质纹理还原 / 细砂生胶底 / 自然墙面与微肌理去脏**：优先 `seedream-5-5`（材质过渡自然、无接缝）。\n"
    "- **极致商业净面 / 地板墙面彻底去脏重构**：优先 `gpt-image-2.6-sunburst`（净面彻底，但避免对细腻麂皮使用粗颗粒提示词）。\n"
    "- **止损换模原则**：同一模型改 1 次后同类瑕疵（如锯齿/脏斑/乱字）仍顽固存在，不要原地硬刷，立即切换更对口的模型或并行出双模型【推荐】/【备选】分支择优。"
)

_MODEL_GUIDE_COLLAB = (
    "### 模型建议口径（当前协作档）\n"
    "- 建待生成卡片时继续把 provider / model 留空由用户在卡片里选择；但在文字回复中给出一句对口模型建议"
    "（真 4K 换品/局部微调/带文字推荐 Nano Banana 3；材质与自然生胶底推荐 Seedream 5.5；地板/背景极致去脏推荐 GPT-2.6），方便用户一键挑对模型。"
)


def detect_playbooks(instruction: Any, focus_brief: Any = "") -> List[str]:
    """根据本轮用户指令与焦点摘要识别命中的垂类手册（按固定顺序去重，最多返回 2 个最相关的）。"""
    text = str(instruction or "").strip()
    if not text:
        return []
    hits = []  # type: List[str]
    for key, pattern in _PATTERNS:
        if pattern.search(text):
            hits.append(key)
    # 焦点带参考图 + 口语纠偏/局部指示短句（如「不太对 / 处理一下 / 红色标的位置 / 没有那个 / 再改下」）也命中商业精修手册
    if not hits and str(focus_brief or "").strip():
        if re.search(
            r"不对|不行|不好|改一下|修一下|处理一下|调整一下|优化一下|重修|返工|清理|干净|"
            r"去掉|抹掉|擦掉|p掉|改掉|换掉|修掉|保留|别动|不要|没有那个|不需要|"
            r"红框|红色标|红圈|圈出来|标的位置|这个位置|这里|这块|这处",
            text,
            re.IGNORECASE,
        ):
            hits.append(PLAYBOOK_COMMERCIAL)
    return hits[:2]


def build_turn_block(instruction: Any, focus_brief: Any = "",
                     autonomy: Any = "collab") -> str:
    """构建本轮按需注入的场景实战手册块；未命中任何场景时返回空串（零上下文开销）。"""
    matched = detect_playbooks(instruction, focus_brief=focus_brief)
    if not matched:
        return ""
    tier = str(autonomy or "").strip().lower()
    sections = [_PLAYBOOK_BODIES[k] for k in matched if k in _PLAYBOOK_BODIES]
    # 涉及图片生成/精修/海报/批量时附上对应自治档的模型分工指引
    if any(k in (PLAYBOOK_COMMERCIAL, PLAYBOOK_POSTER, PLAYBOOK_BATCH) for k in matched):
        if tier in ("managed", "auto"):
            sections.append(_MODEL_GUIDE_MANAGED)
        else:
            sections.append(_MODEL_GUIDE_COLLAB)
    return (
        "###### 系统注入 · 本轮场景实战手册（按需加载，非用户消息）\n"
        + "\n\n".join(sections)
        + "\n###### 系统注入结束"
    )
