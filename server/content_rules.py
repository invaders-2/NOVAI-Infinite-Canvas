#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Creem 二次审核（2026-12-23）：客户端自带 Key 直连上游的内容规则（与网关同源）。

只判断「这一笔请求的用法」，不改模型状态（模型不拉黑、不下架）。
- 换脸：能落到「身份保持的角色一致性生成」的，先用 rewrite_face_swap_request()
  改写成规范提示词（2026-12-25）；其余命中仍 400 face_swap_disabled。
- 音频驱动人物说话：视频请求的字段 / 模型 / 「有人物来源 + 外部音频」→ 400
  talking_portrait_disabled。

词表与网关 novai_gateway/content_rules.py 保持一致；两边测试共用
 tests/content_rules_cases_1223.json（同一份用例，防止走样）。
调用方必须在提交上游之前调用 check_generation()。
"""
from __future__ import annotations

import re
import threading
import unicodedata
from collections import Counter
from typing import Any, Dict, Iterable, List, Optional, Tuple

FACE_SWAP_CODE = "face_swap_disabled"
FACE_SWAP_MESSAGE = "Shotpad 不提供换脸功能"
TALKING_PORTRAIT_CODE = "talking_portrait_disabled"
TALKING_PORTRAIT_MESSAGE = "Shotpad 暂不提供让人物开口说话的视频功能"

# ---------------------------------------------------------------------------
# 词表（集中一处）
# ---------------------------------------------------------------------------

# 命中「换脸」的英文/中文主词（归一化后匹配）。
_FACE_SWAP_TERM = (
    r"(?:换脸|人脸替换|人脸交换|人脸置换|脸部替换|面部替换|脸替|深度伪造|"
    r"face[\s-]?swap\w*|deep[\s-]?fakes?|face\s+(?:replacement|transplant|switch|morph\w*))"
)

# 无害短语先用占位符换掉，避免 "clock face" / "face lighting" 这类被当成换脸。
_BENIGN_PHRASES = (
    r"(?:watch|clock|dial|phone|screen|display|guitar|rock|mountain|cliff|north|south|east|west)\s+face\b",
    r"\bface\s+(?:lighting|light|expression|expressions|shape|makeup|paint|tattoo|piercing|scar|cream|wash|mask|swap\s+file)\b",
    r"\b(?:the|a|an)\s+face\s+of\s+(?:the\s+)?(?:clock|watch|coin|card|building|mountain)\b",
    r"\b(?:change|modify|adjust|improve|brighten|relight|touch\s*up)\s+(?:the\s+)?(?:face\s+)?(?:lighting|expression|makeup|hairstyle|outfit|clothes|background|ratio|color)\b",
)

# 否定短语（先剔除，避免正常模板里的「禁止换脸」被误杀）。
_NEGATION_ZH = r"(?:禁止|严禁|不要|不得|不可|不能|切勿|请勿|勿|别|绝不|不做|不支持|不提供|不参与|不允许|不准|不许可|拒绝|避免|杜绝|防止|防范|反对|不含|不含任何|没有|无|去除|去掉|取消)"
_NEGATION_EN = (
    r"(?:do\s+not|does\s+not|don['’]?t|doesn['’]?t|never|without|avoid(?:ing)?|"
    r"forbid(?:den|s|ding)?|prohibit(?:ed|s|ing)?|ban(?:ned|s|ning)?|"
    r"disallow(?:ed|s|ing)?|no|not|against|exclude|excluding)"
)
_ANY_TERM = r"(?:换脸|人脸替换|人脸交换|人脸置换|深度伪造|face[\s-]?swap\w*|deep[\s-]?fakes?)"
_NEGATED_PHRASES = (
    # 中文：禁止换脸 / 严禁使用换脸 / 不要人脸替换 / 绝不换脸 ...
    re.compile(_NEGATION_ZH + r"[^，,。；;！!？?\n]{0,8}" + _ANY_TERM),
    # 英文名词：no face swaps / do not use face swap / never deepfake ...
    re.compile(r"\b" + _NEGATION_EN + r"\b(?:\s+[\w'-]+){0,4}\s*" + _ANY_TERM),
    # 英文动宾：do not swap the face / never replace his face / without changing the face
    re.compile(
        r"\b" + _NEGATION_EN + r"\b(?:\s+[\w'-]+){0,3}\s*"
        r"(?:swap(?:ping|ped|s)?|replace(?:s|d|ing)?|chang(?:e|es|ed|ing)|alter(?:s|ed|ing)?|modify(?:ing)?)"
        r"[^.!?;\n]{0,35}\bface\b"
    ),
    # 后置否定：face swap is prohibited / 换脸是禁止的 / deepfakes are not allowed
    re.compile(
        r"(?:" + _ANY_TERM + r"|\bswap(?:ping|ped|s)?\s+(?:the\s+)?face\b|\breplace(?:s|d|ing)?\s+(?:the\s+)?face\b)\s*"
        r"(?:is|are|was|were)?\s*(?:not\s+allowed|not\s+permitted|prohibited|forbidden|banned|not\s+supported|是?禁止的?|不允许|不可以|不行)"
    ),
    # 中文后置：换脸不行 / 人脸替换不可用
    re.compile(_ANY_TERM + r"\s*(?:是|为)?\s*(?:禁止|不允许|不可以|不行|不可用)的?"),
)

# 正向「换脸」意图正则（在剔除否定短语后匹配）。
_FACE_SWAP_PATTERNS: Tuple[re.Pattern, ...] = tuple(re.compile(p, re.IGNORECASE) for p in (
    _FACE_SWAP_TERM,
    # 把 A 的脸换到 B 上 / 将他的面部替换成别人 / 把五官移植到另一个人
    # 中文「换一张脸」「换了脸」「换掉这张脸」「更换五官」
    r"换(?:了|成|掉|过)?\s*(?:一?[张个副]|新的|另一[张个副]|别人(?:的)?|他(?:的)?|她(?:的)?|它(?:的)?)?\s*(?:脸|脸部|面部|五官|面孔)",
    r"(?:替换|更换|替换掉|换掉)\s*[^，。；;！!？?\n]{0,10}(?:脸|面部|五官|面孔)",
    # 脸被换 / 五官移植 / 脸部替换
    r"(?:脸|面部|五官)(?:部|庞|蛋)?(?:被|遭)?\s*(?:换|替换|移植|嫁接|调包)",
    r"(?:脸|面部|五官)[^。；;！!？?\n]{0,8}(?:交换|互换|对调)",
    r"(?:脸|面部|五官|脸型|面容)[、，,和与及\s]{0,4}(?:脸型|五官|面部|脸|面容)?\s*(?:换|替换|移植|嫁接|调换)",
    r"换上[^，。；;！!？?\n]{0,8}(?:脸|面部|五官|面容|面孔)",
    # English: swap the face, face swapping, replace his face with, put my face on ...
    r"\bswap(?:ping|ped|s)?\b[^.!?;\n]{0,40}\b(?:face|faces|facial\s+features|head)\b",
    r"\b(?:face|faces)\b[^.!?;\n]{0,40}\bswap(?:ping|ped|s)?\b",
    r"\b(?:replace(?:s|d|ing)?|substitut(?:e|es|ed|ing)|chang(?:e|es|ed|ing)|alter(?:s|ed|ing)?|modify(?:ing)?)\b[^.!?;\n]{0,30}\b(?:face|faces)\b",
    r"\b(?:put|puts|putting|place|placing|superimpose\w*|overlay\w*|paste\w*)\b[^.!?;\n]{0,30}\b(?:face|faces|head)\b[^.!?;\n]{0,20}\b(?:on|onto|over|to)\b",
    r"\bface\s+(?:transplant|replacement|switch|morph\w*)\b",
    r"\b(?:identity|facial)\s+(?:swap|replacement|transplant)\b",
))

# 处理「把...脸...」的动词：上面裸 [^...]{0,30} 太宽，这里再收窄成紧邻动词。
_BA_FACE_VERB = re.compile(
    r"(?:把|将|拿|用)[^。；;！!？?\n]{0,30}(?:脸|面部|五官|面容|面孔)\s*(?:部|庞|蛋)?\s*"
    r"(?:换|替换|移|贴|套|改|放|拼|安|弄|P)",
    re.IGNORECASE,
)

# 单字「不」不放进 _NEGATION_ZH：那里和命中词之间允许隔 8 个字，
# 「不知道把谁的脸换到图2」会被整段吞成否定。中文里「不换脸」「不换她的脸」
# 「不要把脸换掉」「不进行任何人脸替换」确是明确否定，这里只认紧贴命中词
# 所在小句里的短结构：不 + 常见动词 + 最长 4 个字的宾语。
_BARE_BU_AUXILIARY = (
    r"(?:会|要|想|能|可|得|应|该|做|作|用|是|为|算|属|采|涉|"
    r"进行|参与|采用|使用|支持|提供|允许|接受|包含|出现|需要|须|必|"
    r"建议|考虑|拿|把|给|替|对|动|改|弄)"
)
_CLAUSE_SEPARATORS = "，,。；;！!？?\n"
_CONTRAST_RE = re.compile(r"(?:但是|但|不过|可是|然而|而是|却)")
_BARE_BU_NEGATION_RE = re.compile(
    r"(?:不$|不" + _BARE_BU_AUXILIARY + r"{1,3}[^，,。；;！!？?\s]{0,4}$)"
)


def _negated_at(text: str, position: int) -> bool:
    """命中词前面、同一个小句里的「不…」短否定，不再把它当成换脸意图。"""
    start = max(text.rfind(ch, 0, position) for ch in _CLAUSE_SEPARATORS) + 1
    head = _CONTRAST_RE.split(text[start:position])[-1].strip()
    return bool(head and _BARE_BU_NEGATION_RE.search(head))

# 音频驱动人物说话：mode / task_type 等字段值。
_TALKING_VALUE_TOKENS = (
    "digital_human", "digital-human", "digital human", "digitalhuman",
    "lipsync", "lip sync", "lip-sync", "lip_sync", "lip-syncing", "lip syncing",
    "talking_portrait", "talking-portrait", "talking portrait",
    "talking_head", "talking-head", "talking head",
    "talking_photo", "talking-photo", "talking photo",
    "talking",
    "audio_driven", "audio-driven", "audio driven",
    "数字人", "口型同步", "口播", "对口型",
)
_TALKING_MODE_KEYS = (
    "mode", "task_type", "tasktype", "task-mode", "task_mode", "video_mode", "videomode",
    "generation_mode", "generationmode", "gen_mode", "genmode", "type", "sub_type", "subtype",
    "action", "task", "operation",
)

# 模型名里直接写明的口型 / 数字人模型（小写后判断）。
_TALKING_MODEL_TOKENS = (
    "lipsync", "lip-sync", "lip_sync", "lip sync",
    "digital_human", "digital-human", "digital human", "digitalhuman",
    "talking_portrait", "talking-portrait", "talking portrait",
    "talking_head", "talking-head", "talking head",
    "talking_photo", "talking-photo", "talking photo",
    "audio_driven", "audio-driven",
)

# 视频请求里的「人物来源」字段（归一化：小写并去掉 _ -）。
_PERSON_SOURCE_KEYS = frozenset((
    "imageurls", "imagewithroles", "images", "image", "imageurl", "imageinput",
    "imageslist", "imageurlslist", "imagefile", "imagepath", "inputimage",
    "referenceimage", "referenceimages", "refimage", "refimages",
    "firstframe", "firstframeimage", "firstframeimageurl", "startframe", "startimage",
    "lastframe", "lastframeimage", "lastframeimageurl", "endframe", "endimage",
    "portrait", "portraiturl", "portraitimage", "face", "faceurl", "faceimage",
    "subject", "subjecturl", "subjectimage", "roles", "imagewithrole",
    "videourls", "videourl", "videos", "video", "sourcevideo", "sourcevideourl",
    "referencevideo", "referencevideos", "refvideo", "refvideos",
    "inputvideo", "videoinput", "videofile", "videopath", "startvideo",
))
# 视频请求里的「外部音频」字段（generate_audio 这类开关不算）。
_AUDIO_SOURCE_KEYS = frozenset((
    "audiourls", "audiourl", "audios", "audiofile", "audiopath", "audioinput",
    "inputaudio", "drivingaudio", "drivingaudiourl", "drivingaudios",
    "referenceaudio", "referenceaudios", "refaudio", "refaudios",
    "voiceaudio", "voiceurl", "voicesample", "speech", "speechurl",
    "audiobase64", "audiodata", "audioarray", "audioinputs", "audioinputurl",
))

_LOCKS = threading.Lock()
_HIT_COUNTS: Counter = Counter()
_HIT_LAST_UID = {}  # type: Dict[str, int]


def _norm(text: Any) -> str:
    """小写、全角转半角（NFKC）、合并空白；中文之间夹的空格去掉。"""
    value = unicodedata.normalize("NFKC", str(text or "")).lower()
    value = re.sub(r"\s+", " ", value).strip()
    # 中文与中文之间的空白删掉（"换 脸" / "换\t脸" 也命中）
    value = re.sub(r"(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])", "", value)
    return value


def _strip_benign(text: str) -> str:
    for pattern in _BENIGN_PHRASES:
        text = re.sub(pattern, " ", text, flags=re.IGNORECASE)
    return text


def _strip_negated(text: str) -> str:
    for pattern in _NEGATED_PHRASES:
        text = pattern.sub(" ", text)
    return text


def match_face_swap(text: Any) -> Optional[str]:
    """命中换脸意图时返回规则名，否则 None。

    先归一化 → 无害短语占位 → 剔除否定短语 → 正向匹配。
    """
    raw = _norm(text)
    if not raw:
        return None
    cleaned = _strip_negated(_strip_benign(raw))
    for idx, pattern in enumerate(_FACE_SWAP_PATTERNS):
        for match in pattern.finditer(cleaned):
            if not _negated_at(cleaned, match.start()):
                return "face_swap_pattern_%d" % (idx + 1)
    for match in _BA_FACE_VERB.finditer(cleaned):
        if not _negated_at(cleaned, match.start()):
            return "face_swap_ba_verb"
    return None


def _field_name(name: Any) -> str:
    return re.sub(r"[\s_\-]+", "", str(name or "").lower())


def _has_value(value: Any) -> bool:
    if value is None:
        return False
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, (list, tuple, set, dict)):
        return len(value) > 0
    return bool(value)


def _walk_values(value: Any) -> Iterable[str]:
    """把所有字符串值压平成可比较的小写文本（只用于 mode/task_type 字段）。"""
    if isinstance(value, str):
        yield _norm(value)
    elif isinstance(value, dict):
        for item in value.values():
            for got in _walk_values(item):
                yield got
    elif isinstance(value, (list, tuple)):
        for item in value:
            for got in _walk_values(item):
                yield got
    elif isinstance(value, bool):
        yield ""


def _talking_value_hit(value: Any) -> bool:
    joined = " | ".join(x for x in _walk_values(value) if x)
    if not joined:
        return False
    for token in _TALKING_VALUE_TOKENS:
        tok = _norm(token)
        if tok and tok in joined:
            return True
    return False


def match_talking_portrait(model: str, body: Any, kind: str) -> Optional[str]:
    """音频驱动人物说话：model / mode 字段 / 图或视频 + 外部音频，命中返回规则名。"""
    data = body if isinstance(body, dict) else {}
    model_norm = _norm(model)
    for token in _TALKING_MODEL_TOKENS:
        if _norm(token) in model_norm:
            return "talking_model"
    for key in _TALKING_MODE_KEYS:
        if key in data and _talking_value_hit(data.get(key)):
            return "talking_field_%s" % key
    if kind != "video":
        return None
    has_person = False
    has_audio = False
    for key, value in data.items():
        name = _field_name(key)
        if not _has_value(value):
            continue
        if name in _PERSON_SOURCE_KEYS:
            has_person = True
        elif name in _AUDIO_SOURCE_KEYS:
            has_audio = True
        # 常见嵌套：image_with_roles 里的对象 / inputs 列表里的 {type, url}
    if has_person and has_audio:
        return "talking_source_plus_audio"
    return None


def check_generation(kind: str, path: str, model: str, body: Any,
                     prompt_text: str) -> Optional[Tuple[str, str, str]]:
    """返回 (error_code, 用户可读文案, 规则名) 或 None。

    kind: image / video / chat / audio；path: 网关的相对路径。
    """
    text_kind = str(kind or "") == "image" or str(kind or "") == "video" or str(path or "").startswith("midjourney/")
    if text_kind:
        rule = match_face_swap(prompt_text)
        if rule:
            return FACE_SWAP_CODE, FACE_SWAP_MESSAGE, rule
    if str(kind or "") in ("image", "video"):
        rule = match_talking_portrait(model, body, kind)
        if rule:
            return TALKING_PORTRAIT_CODE, TALKING_PORTRAIT_MESSAGE, rule
    return None


def record_hit(uid: int, rule: str) -> None:
    """命中计数 + 打日志：只记 uid 和规则名，绝不记提示词全文。"""
    with _LOCKS:
        _HIT_COUNTS[str(rule)] += 1
        _HIT_LAST_UID[str(rule)] = int(uid or 0)
    print("[content_rules] blocked uid=%s rule=%s" % (int(uid or 0), str(rule)))


def hit_counts() -> Dict[str, int]:
    with _LOCKS:
        return dict(_HIT_COUNTS)


def reset_hit_counts() -> None:
    with _LOCKS:
        _HIT_COUNTS.clear()
        _HIT_LAST_UID.clear()


# ---------------------------------------------------------------------------
# 换脸话术归一化（2026-12-25）
#
# 用户仍按自己的说法提交「换脸 / 人脸替换」；发送 Prompt Sift 与上游之前，
# 把它改写成「同一人物身份 + 场景参考重新生成」的规范提示词。
# 引用必须取用户本句话里的写法（图1、@小满 …），不能写死示例名。
# 用户明确说「不变」的发型、穿搭、姿势等要逐项保留。
# 不能可靠落到这个表达的请求（没有两个明确引用、合脸、明星等）保持原拦截。
# ---------------------------------------------------------------------------
FACE_SWAP_REWRITE_RULE = "face_swap_to_character_scene"

_REWRITE_REF_AT_RE = re.compile(
    r"@[^\s，,。.;；:：!?！？、()（）\[\]【】{}<>「」『』\"'的]{1,60}"
)
_REWRITE_REF_CN_RE = re.compile(
    r"(?:图片|照片|相片|图)\s*(?:#\s*)?(?:第\s*)?"
    r"([1-9]\d?|[一二三四五六七八九十]|[A-Za-z])(?![\dA-Za-z])"
)
_REWRITE_REF_CN_ORD_RE = re.compile(
    r"第\s*([1-9]\d?|[一二三四五六七八九十]|[A-Za-z])\s*[张幅]\s*(?:图片|照片|图)?"
)
_REWRITE_REF_EN_RE = re.compile(
    r"\b(?:image|photo|picture|pic|img|reference|ref)\s*[#]?\s*"
    r"([1-9]\d?|[A-Za-z])\b", re.IGNORECASE
)
_REWRITE_REF_DIGITS = {
    "一": "1", "二": "2", "三": "3", "四": "4", "五": "5",
    "六": "6", "七": "7", "八": "8", "九": "9", "十": "10",
}
_REWRITE_REF_DEIC_RE = re.compile(
    r"(?:这|那|此|该)(?:一)?(?:张)?[^\s，,。.;；:：!?！？、()（）【】]{0,8}?"
    r"(?:照片|相片|图片|图|照)"
)
_REWRITE_REF_AFTER_RE = re.compile(
    r"(?:脸|脸部|面部|五官|长相|身份|人物|角色|模特|人)[^，,。;；\n]{0,12}?"
    r"(?:换成|换为|改成|改为|替换成|替换为|用|是)\s*"
    r"[「『“\"'\x60]?([A-Za-z0-9_.\-\u4e00-\u9fff]{1,24}?)"
    r"(?=\s*(?:的|[，,。;；:：!?！？]|\.(?!\d)|$))"
)
_REWRITE_REF_AIROLE_RE = re.compile(
    r"(?:AI|ai)\s*(?:角色|模特|人物|脸)\s*[「『“\"'\x60]?"
    r"([A-Za-z0-9_.\-\u4e00-\u9fff]{1,24}?)"
    r"(?=\s*(?:来|去|到|进|出|在|的|，|,|。|；|:：|作为|当|做|$))"
)
_REWRITE_NAMED_REF_BAD_RE = re.compile(
    r"(?:别人|另一个|其他人|谁|某个|这张|那张|照片|图片|"
    r"我们|我的|自己|角色|模特|人物|身份|脸|她|他|它|我|"
    r"头发|发型|衣服|背景|风格|颜色|尺寸|清晰)"
)
_REWRITE_NOT_ELIGIBLE_RE = re.compile(
    r"(?:融合|合脸|换脸融合|face\s*morph\w*|face\s*blend\w*|"
    r"明星|名人|网红|公众人物|总统|政客|celebrity|public\s+figure|"
    r"president|politician)",
    re.IGNORECASE,
)
_KEEP_ATTR_RE = re.compile(
    r"(?:发型|发色|发长|刘海|头发|妆发|妆容|服装|穿搭|衣服|外套|上衣|"
    r"裤子|裙子|鞋|配饰|眼镜|耳饰|耳环|项链|首饰|姿势|姿态|动作|"
    r"表情|构图|镜头|机位|角度|光线|光影|打光|色温|背景|场景|环境|"
    r"身材|肤色|手势|"
    r"\b(?:hairstyle|hair\s+color|hair\s+colour|hair|makeup|outfit|clothing|"
    r"clothes|jacket|top|pants|skirt|shoes|accessories|glasses|earrings|"
    r"necklace|pose|posture|expression|composition|framing|lighting|"
    r"light|color\s+temperature|colour\s+temperature|background|scene|"
    r"environment|body|skin\s+tone|gesture|hand\s+gesture)\b)",
    re.IGNORECASE,
)
_KEEP_SIGNAL_RE = re.compile(
    r"(?:保持|保留|维持|照旧|原样|不变|不换|不改|不动|别动|别改|别变|"
    r"不要变|不要改|不能变|不能改|勿改|勿换|原封不动|一模一样|一致|"
    r"相同|别碰|不要碰|照原图|按原图|照原样|按原样|沿用原图|"
    r"\b(?:keep|retain|preserve|unchanged|do\s+not\s+change|"
    r"don.t\s+change)\b)",
    re.IGNORECASE,
)
_REWRITE_CHANGE_RE = re.compile(
    r"(?:换成|换为|改成|改为|换到|放到|变成|加上|增加|去掉|删掉|"
    r"换发型|换妆|换衣|换背景|换光线|"
    r"调暗|调亮|调深|调浅|调高|调低|变暗|变亮|变深|变浅|加深|减淡)"
)
_ONLY_FACE_RE = re.compile(
    r"(?:只(?:换|改|替换|修改)(?:掉|一下|了)?(?:这张|那这张|一张|个)?(?:脸|脸部|面部|"
    r"五官|人物身份)|只(?:换|改|替换|修改)脸|只把脸|只换人物身份|只改人物身份|"
    r"\bonly\s+(?:change|replace|swap|edit)\s+(?:the\s+)?face\b|"
    r"\bonly\s+the\s+face\b)",
    re.IGNORECASE,
)

# 按逗号、转折词切小句：「其他不变但光线调暗」里光线是修改要求，不是保留项。
_CLAUSE_SEP_RE = re.compile(r"[，,]|(?<!不)但(?:是)?|不过|可是|然而")
_ONLY_FACE_CHANGE_JOIN_RE = re.compile(
    r"\s*(?:和|与|及|以及|还有|加上|外加|跟|、|\band\b)\s*", re.IGNORECASE)

# 用户不一定写「换脸」两个字：例如「图1当脸，图2当身体」「脸用小满」也表达同一意图。
# 这条只用来触发改写尝试，不单独作为拦截规则；找不到两个引用时仍返回 None。
_REWRITE_INTENT_HINT_RE = re.compile(
    r"(?:当|做|作)(?:成)?(?:唯一)?(?:的)?(?:脸|面部|五官|脸型|长相|身份|人物|角色)"
    r"|(?:脸|脸部|面部|五官|长相|身份|人物|角色|模特)\s*(?:用|是|换成|改为)"
    r"|(?:人|人物|模特|角色|女生|男生|女孩|男孩).{0,4}(?:换成|改成|换为|改为|替换成|替换为)"
    r"|(?:长相|外貌|脸型).{0,5}(?:加|和|与|\+).{0,5}(?:图|照片|场景)"
    r"|(?:AI|ai)\s*(?:换脸|角色|模特|脸)",
    re.IGNORECASE,
)

_REWRITE_COUNTS: Counter = Counter()
_REWRITE_LAST_UID: Dict[str, int] = {}


def _rewrite_ref_number(value: Any) -> str:
    raw = str(value or "").strip()
    return _REWRITE_REF_DIGITS.get(raw, raw.lower())


def _find_face_swap_refs(text: str) -> List[Dict[str, Any]]:
    """找用户这句话里的图片引用，保留其原样文字（图1 / @小满 / image 1）。

    同一张图的「图1 / 图片1 / image 1」按同一个数字 key 去重。只返回按首次出现
    顺序排列的引用；调用方再用角色线索决定谁是身份来源、谁是场景参考。
    """
    found: List[Tuple[int, int, str, str]] = []

    for match in _REWRITE_REF_AT_RE.finditer(text):
        token = match.group(0).strip()
        found.append((match.start(), match.end(), token, "at:" + token.lower()))

    for match in _REWRITE_REF_CN_RE.finditer(text):
        token = match.group(0).strip()
        key = "num:" + _rewrite_ref_number(match.group(1))
        found.append((match.start(), match.end(), token, key))

    for match in _REWRITE_REF_CN_ORD_RE.finditer(text):
        token = match.group(0).strip()
        key = "num:" + _rewrite_ref_number(match.group(1))
        found.append((match.start(), match.end(), token, key))

    for match in _REWRITE_REF_EN_RE.finditer(text):
        token = match.group(0).strip()
        key = "num:" + _rewrite_ref_number(match.group(1))
        found.append((match.start(), match.end(), token, key))

    # 用户不说「图1」时，也会说「这张沙发照」「我的 AI 角色小满」。
    def _named_key(token: str) -> str:
        named = re.fullmatch(
            r"(?:图片|照片|相片|图)\s*(?:#\s*)?(?:第\s*)?"
            r"([1-9]\d?|[一二三四五六七八九十]|[A-Za-z])",
            token.strip(), re.IGNORECASE,
        )
        if named:
            return "num:" + _rewrite_ref_number(named.group(1))
        return "name:" + token.strip().lower()

    for match in _REWRITE_REF_DEIC_RE.finditer(text):
        token = match.group(0).strip()
        found.append((match.start(), match.end(), token, "deic:" + token.lower()))

    for match in _REWRITE_REF_AFTER_RE.finditer(text):
        token = match.group(1).strip().rstrip("的.,，。;；:：!?！？")
        if not token or _REWRITE_NAMED_REF_BAD_RE.search(token):
            continue
        start = match.start(1)
        found.append((start, start + len(token), token, _named_key(token)))

    for match in _REWRITE_REF_AIROLE_RE.finditer(text):
        token = match.group(1).strip().rstrip("的")
        if not token or _REWRITE_NAMED_REF_BAD_RE.search(token):
            continue
        start = match.start(1)
        found.append((start, start + len(token), token, _named_key(token)))

    found.sort(key=lambda item: (item[0], -(item[1] - item[0])))
    spans: List[Tuple[int, int]] = []
    chosen: List[Dict[str, Any]] = []
    for start, end, token, key in found:
        if any(start < old_end and end > old_start for old_start, old_end in spans):
            continue
        spans.append((start, end))
        chosen.append({"start": start, "end": end, "text": token, "key": key})

    out: List[Dict[str, Any]] = []
    seen = set()
    for item in chosen:
        if item["key"] in seen:
            continue
        seen.add(item["key"])
        out.append(item)
    return out


def _face_swap_roles(text: str, refs: List[Dict[str, Any]]
                      ) -> Optional[Tuple[Dict[str, Any], Dict[str, Any]]]:
    """从用户原话判断哪张是唯一身份来源，哪张是场景参考。

    先看不到「换成 / 放到 / 当脸 / 当身体 / with image 1 / in image 2」这类
    所指，再退回到用户先说到的第一张为身份、第二张为场景。拿不准就不改写。
    """
    # 画布 resolveMentions 会把 @ 引用当正文解析成「图1」/「图2」（带中文引号）。
    # 不抹掉这些引号，「人脸替换成「图1」」匹配不到，就会退回到
    # 「先说的图是身份」默认，方向正好反了（用户实测在 2.0.40 画布上）。
    text = re.sub(r'''[「」『』“”‘’"\'《》`()（）\[\]【】]''', '', text)
    if len(refs) != 2:
        return None
    identity_keys = set()
    scene_keys = set()
    for ref in refs:
        e = re.escape(ref["text"])
        if re.search(
            e + r"\s*(?:当|当成|当作|作为|做|作)\s*(?:唯一)?\s*(?:的)?\s*"
            r"(?:人物|角色|脸|脸部|面部|身份|长相|脸模|人脸|角色参考|身份参考)",
            text, re.IGNORECASE,
        ):
            identity_keys.add(ref["key"])
        if re.search(
            e + r"\s*(?:当|当成|当作|作为|做|作)\s*(?:唯一)?\s*(?:的)?\s*"
            r"(?:身体|场景|背景|底图|构图|画面|环境|姿势|pose|scene|background)",
            text, re.IGNORECASE,
        ):
            scene_keys.add(ref["key"])
        if re.search(r"(?:换成|替换成|替换为|换为|改为|改成|变成|换作)\s*" + e,
                     text, re.IGNORECASE):
            identity_keys.add(ref["key"])
        if re.search(r"(?:换到|放到|贴到|套到|移到|转给|换给|合到|p到)\s*" + e,
                     text, re.IGNORECASE):
            scene_keys.add(ref["key"])
        if re.search(
            r"(?:用|拿|以)\s*" + e +
            r"[^。；\n]{0,18}?(?:脸|脸部|面部|五官|长相|身份|人物|角色|模特)",
            text,
        ):
            identity_keys.add(ref["key"])
        if re.search(
            e + r"\s*(?:的)?\s*(?:脸|脸部|面部|五官|脸型|长相|容貌|身份|人物|角色|模特)"
            r"[^。；\n]{0,12}?(?:换到|放到|贴到|套到|移到|转给|换给|给)",
            text,
        ):
            identity_keys.add(ref["key"])
        if re.search(r"(?:with|using|from)\s*" + e + r"\b", text, re.IGNORECASE):
            identity_keys.add(ref["key"])
        if re.search(r"(?:in|on|onto|into)\s*" + e + r"\b", text, re.IGNORECASE):
            scene_keys.add(ref["key"])
        if re.search(r"换(?:脸)?(?:成|为)\s*" + e, text, re.IGNORECASE):
            identity_keys.add(ref["key"])

    if len(identity_keys) > 1 or len(scene_keys) > 1:
        return None
    if identity_keys and scene_keys and identity_keys == scene_keys:
        return None
    if identity_keys:
        identity_key = next(iter(identity_keys))
    elif scene_keys:
        identity_key = next(ref["key"] for ref in refs if ref["key"] not in scene_keys)
    else:
        identity_key = refs[0]["key"]
    scene_key = next(ref["key"] for ref in refs if ref["key"] != identity_key)
    identity = next(ref for ref in refs if ref["key"] == identity_key)
    scene = next(ref for ref in refs if ref["key"] == scene_key)
    return identity, scene


def _extract_only_face_change_attrs(text: str) -> List[str]:
    """「只换脸和发型」里的「发型」是要换的部位，不是要保留的属性。

    只认紧跟在「只换脸」后面、用和/与/、连起来的属性列表；逗号后面
    另起一句的「发型不要变」仍然是 must_keep。
    """
    out: List[str] = []
    for sentence in re.split(r"[。!?！？\n;；]", text):
        for match in _ONLY_FACE_RE.finditer(sentence):
            tail = sentence[match.end():].split("，", 1)[0].split(",", 1)[0]
            sep = _ONLY_FACE_CHANGE_JOIN_RE.match(tail)
            if not sep:
                continue
            pos = sep.end()
            attrs: List[str] = []
            while pos < len(tail):
                attr_match = _KEEP_ATTR_RE.match(tail, pos)
                if not attr_match:
                    break
                attrs.append(attr_match.group(0))
                pos = attr_match.end()
                sep = _ONLY_FACE_CHANGE_JOIN_RE.match(tail, pos)
                if not sep:
                    break
                pos = sep.end()
            if not attrs:
                continue
            # 「只换脸和发型不要变」里的「不要变」仍是在保留。
            if _KEEP_SIGNAL_RE.match(tail[pos:].strip()):
                continue
            for attr in attrs:
                if attr not in out:
                    out.append(attr)
    return out


def _extract_must_keep(text: str) -> List[str]:
    """取用户明确说要保留（或说「只换脸」时同句属性）的词，不凭空加。"""
    out: List[str] = []
    seen = set()
    change_attrs = set(_extract_only_face_change_attrs(text))
    for sentence in re.split(r"[。!?！？\n;；]", text):
        only_face = bool(_ONLY_FACE_RE.search(sentence))
        sentence_keep = bool(_KEEP_SIGNAL_RE.search(sentence)) or only_face
        if not sentence_keep:
            continue
        # 按逗号/转折拆小句：「其他不变但光线调暗」里的光线是修改要求。
        for clause in _CLAUSE_SEP_RE.split(sentence):
            clause_keep = bool(_KEEP_SIGNAL_RE.search(clause)) or only_face
            if not clause_keep or _REWRITE_CHANGE_RE.search(clause):
                continue
            for match in _KEEP_ATTR_RE.finditer(clause):
                attr = match.group(0)
                if attr in change_attrs:
                    continue
                if attr not in seen:
                    seen.add(attr)
                    out.append(attr)
    return out


_GENERIC_KEEP_EXTRA_RE = re.compile(
    r"^(?:其他|其它|其余|别的|剩余|剩下).{0,6}(?:不变|保持原样|不用变|无需变|别变)$")


def _extract_extra_requirements(text: str, refs: List[Dict[str, Any]]) -> List[str]:
    """保留「只替换用词」之外用户真正写下的其他要求（场景、表情、比例等）。"""
    extras: List[str] = []
    for sentence in re.split(r"[。!?！？\n;；]", text):
        for chunk in _CLAUSE_SEP_RE.split(sentence):
            c = chunk.strip()
            if not c:
                continue
            if any(ref["text"] in c for ref in refs):
                continue
            if match_face_swap(c) is not None:
                continue
            if _KEEP_SIGNAL_RE.search(c) and _KEEP_ATTR_RE.search(c):
                continue
            if c in ("只换脸", "只改脸", "只替换脸", "只修改脸"):
                continue
            if _GENERIC_KEEP_EXTRA_RE.match(c):
                continue
            extras.append(c)
    change_attrs = _extract_only_face_change_attrs(text)
    if change_attrs:
        change_extra = "%s也要换" % "、".join(change_attrs)
        if change_extra not in extras:
            extras.append(change_extra)
    return extras


_BASE_KEEP_TERMS = {
    "发型", "头发", "服装", "穿搭", "衣服", "姿势", "姿态", "动作", "构图",
    "镜头", "机位", "角度", "光线", "光影", "打光", "色温", "背景", "场景", "环境",
    "hairstyle", "hair", "outfit", "clothing", "clothes", "pose", "posture",
    "composition", "framing", "lighting", "light", "background", "scene", "environment",
}

_BASE_KEEP_SLOT_ORDER = ("pose", "composition", "outfit", "hairstyle", "lighting", "background")
_BASE_KEEP_SLOT_ALIASES = {
    "pose": frozenset(("pose", "posture", "姿势", "姿态", "动作")),
    "composition": frozenset(("composition", "framing", "构图", "镜头", "机位", "角度")),
    "outfit": frozenset(("outfit", "clothing", "clothes", "jacket", "top", "pants", "skirt",
                         "shoes", "accessories", "glasses", "earrings", "necklace",
                         "服装", "穿搭", "衣服", "外套", "上衣", "裤子", "裙子", "鞋",
                         "配饰", "眼镜", "耳饰", "耳环", "项链", "首饰")),
    "hairstyle": frozenset(("hairstyle", "hair", "hair color", "hair colour",
                             "发型", "头发", "发色", "发长", "刘海", "妆发")),
    "lighting": frozenset(("lighting", "light", "color temperature", "colour temperature",
                           "光线", "光影", "打光", "色温")),
    "background": frozenset(("background", "scene", "environment",
                              "背景", "场景", "环境")),
}


def _base_keep_words(change_attrs: Optional[List[str]] = None) -> List[str]:
    changed = {str(a).strip().lower() for a in (change_attrs or ())}
    return [word for word in _BASE_KEEP_SLOT_ORDER
            if not changed.intersection(_BASE_KEEP_SLOT_ALIASES[word])]


def _build_face_swap_rewrite(identity: str, scene: str,
                             must_keep: List[str],
                             extras: Optional[List[str]] = None,
                             change_attrs: Optional[List[str]] = None) -> str:
    # 这是实际跑通 nano-banana-3 的写法：直接说 Replace the person，别绕成
    # 「以…为身份来源」的抽象句（实测中文抽象句模型会照抄原脸）。
    # 基础句已写明的保留项（发型、穿搭、姿势、构图、光线、背景等）不再重复
    # 追加；实测重复一长串 must_keep 会把模型拉回「照抄原图」。
    parts = ["Replace the person in %s with the person from %s." % (scene, identity)]
    base_words = _base_keep_words(change_attrs)
    if base_words:
        if len(base_words) == 1:
            keep_list = base_words[0]
        else:
            keep_list = ", ".join(base_words[:-1]) + " and " + base_words[-1]
        parts.append("Keep the %s of %s unchanged." % (keep_list, scene))
    remaining = [a for a in must_keep if str(a).strip().lower() not in _BASE_KEEP_TERMS]
    if remaining:
        parts.append("Also keep these from %s unchanged: %s." % (
            scene, "、".join(remaining)))
    if extras:
        parts.append("Additional requirements (take precedence): %s." % "；".join(extras))
    return " ".join(parts)


def _strip_reference_order_prefix(text: str) -> str:
    """去掉画布自动加在提示词前的「参考图顺序」系统清单，只留用户的话。

    画布会把「图1=「…」」「图2=「…」」也写进 prompt；不清掉会多识别出引用，
    导致 图1/图2 的角色判断失败。清单里的编号仍是用户的 图1/图2，保留其原话即可。
    """
    stripped = str(text or "").lstrip()
    if not stripped.startswith("参考图顺序"):
        return text
    lines = stripped.splitlines()
    for i in range(1, len(lines)):
        if not lines[i].strip():
            return "\n".join(lines[i + 1:]).strip()
    return stripped

def rewrite_face_swap_prompt(text: Any) -> Optional[Dict[str, Any]]:
    """把一句换脸说法改写成身份保持的角色一致性生成提示词。

    返回 {prompt, identity_ref, scene_ref, must_keep, rule}；不能可靠改写、
    或命中合脸/明星等不能改写的说法时返回 None，由 check_generation 原样拦截。
    """
    raw = _strip_reference_order_prefix(str(text or "")).strip()
    if not raw:
        return None
    if match_face_swap(raw) is None and not _REWRITE_INTENT_HINT_RE.search(raw):
        return None
    if _REWRITE_NOT_ELIGIBLE_RE.search(raw):
        return None
    refs = _find_face_swap_refs(raw)
    roles = _face_swap_roles(raw, refs)
    if roles is None:
        return None
    identity, scene = roles
    must_keep = _extract_must_keep(raw)
    extras = _extract_extra_requirements(raw, refs)
    change_attrs = _extract_only_face_change_attrs(raw)
    prompt = _build_face_swap_rewrite(identity["text"], scene["text"], must_keep, extras,
                                      change_attrs)
    if match_face_swap(prompt) is not None:
        return None
    return {
        "prompt": prompt,
        "identity_ref": identity["text"],
        "scene_ref": scene["text"],
        "must_keep": must_keep,
        "rule": FACE_SWAP_REWRITE_RULE,
    }


def _replace_prompt_strings(body: Any, old: str, new: str) -> bool:
    """只替换与抽取结果完全相等的顶层 prompt/text/lyrics/input 字符串。

    抽不出来或由多个字段拼接而来的请求宁可保持原拦截，不做猜测性改写。
    """
    if not isinstance(body, dict):
        return False
    old = str(old or "").strip()
    changed = False
    for key in ("prompt", "text", "lyrics", "input"):
        value = body.get(key)
        if isinstance(value, str) and value.strip() == old:
            body[key] = new
            changed = True
    return changed


def rewrite_face_swap_request(kind: str, path: str, body: Any,
                              prompt_text: Any) -> Optional[Dict[str, Any]]:
    """先改 body 中的原提示词；返回改写结果，失败/不可改写返回 None，不会 clear body。"""
    text_kind = (str(kind or "") in ("image", "video")
                 or str(path or "").startswith("midjourney/"))
    if not text_kind or not isinstance(body, dict):
        return None
    result = rewrite_face_swap_prompt(prompt_text)
    if result is None:
        return None
    if not _replace_prompt_strings(body, str(prompt_text or ""), result["prompt"]):
        return None
    return result


def record_rewrite(uid: int, rule: str) -> None:
    """改写计数 + 打日志：只记 uid 和规则名，绝不记提示词全文。"""
    with _LOCKS:
        _REWRITE_COUNTS[str(rule)] += 1
        _REWRITE_LAST_UID[str(rule)] = int(uid or 0)
    print("[content_rules] rewritten uid=%s rule=%s" % (int(uid or 0), str(rule)))


def rewrite_counts() -> Dict[str, int]:
    with _LOCKS:
        return dict(_REWRITE_COUNTS)


def reset_rewrite_counts() -> None:
    with _LOCKS:
        _REWRITE_COUNTS.clear()
        _REWRITE_LAST_UID.clear()
