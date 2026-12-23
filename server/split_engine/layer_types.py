from __future__ import annotations

"""拆分结果的数据结构：本地引擎与云端引擎共用。

放在单独模块，是为了让云端路径不必 import 本地抠图/识别模块（onnxruntime 等只在
SPLIT_ENGINE=local 时才加载）。pipeline.py 仍然导出这两个名字，旧调用方不受影响。
"""

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

from PIL import Image


@dataclass
class Layer:
    name: str
    kind: str
    role: str
    bbox: Tuple[int, int, int, int]      # 原图像素
    image: Image.Image                   # 已裁到 bbox 大小（RGBA）
    text: Optional[str] = None
    style: Optional[Dict[str, Any]] = None
    confidence: Optional[float] = None
    z: int = 0
    id: str = ""
    # 与文字层 alpha 的重叠像素数（文字层/背景恒为 0）：>0 表示这层压着字，可在精修里手动擦
    text_overlap: int = 0
    # 转存进素材库后的地址（云端结果 URL 会过期，落库后的 URL 不会）
    asset_url: str = ""
    # 像素来源：upstream = 上游拆出来的 RGBA（默认）；original = 用原图重合成
    pixel_source: str = "upstream"
    # 判定依据 / 识别原文等透传字段（如 ocrText、textGate）：按原样进层的 meta JSON 与 meta.json
    meta: Dict[str, Any] = field(default_factory=dict)

    @property
    def area(self) -> int:
        return int(self.image.width * self.image.height)


def empty_partial() -> Dict[str, Any]:
    return {"ok": True, "failed_steps": []}


@dataclass
class PipelineResult:
    layers: List[Layer] = field(default_factory=list)
    warnings: List[str] = field(default_factory=list)
    engine: str = "local"
    width: int = 0
    height: int = 0
    source_sha256: str = ""
    cloud_bundle: str = ""
    fill: str = "local"
    timings: Dict[str, int] = field(default_factory=dict)
    # 部分失败：ok=false + failed_steps（cloud 引擎才会置 false）
    partial: Dict[str, Any] = field(default_factory=empty_partial)
    resolution: str = ""
    model: str = ""
    # 这次拆分的价格：{mode: "credits"|"own_key", credits: int|None}
    price: Dict[str, Any] = field(default_factory=dict)
    extra: Dict[str, Any] = field(default_factory=dict)

    @property
    def assets(self) -> Dict[str, Any]:
        return self.extra
