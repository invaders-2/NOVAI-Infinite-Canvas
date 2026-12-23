#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Creem 二次审核（2026-12-23）：客户端自带 Key 直连上游的内容规则（与网关同源）。

只判断「这一笔请求的用法」，不改模型状态（模型不拉黑、不下架）。
- 换脸：图片 / 视频 / Midjourney 的提示词命中 → 400 face_swap_disabled。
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
        if pattern.search(cleaned):
            return "face_swap_pattern_%d" % (idx + 1)
    if _BA_FACE_VERB.search(cleaned):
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
