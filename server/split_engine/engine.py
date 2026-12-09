from __future__ import annotations

"""引擎分发：默认云端分层（APIMart gemini-nano-banana-3），SPLIT_ENGINE=local 才用旧本地实现。

本地实现（pipeline.py）会 import 抠图 / OCR / 补全模块；商业路径不碰这些，只有显式打开
本地开关时才 import，保证 onnxruntime / tsmodels / tesseract 不在默认链路里。
"""

from typing import Callable, Dict, List, Optional

from . import config
from .image_io import LoadedImage
from .layer_types import PipelineResult


def run(
    loaded: LoadedImage,
    mode: str = "auto",
    prompt: str = "",
    selection: Optional[Dict[str, int]] = None,
    max_layers: int = 16,
    want_text: bool = True,
    force_cloud_fill: bool = False,
    allow_cloud: bool = True,
    should_cancel: Optional[Callable[[], bool]] = None,
    job=None,
    steps: Optional[List[str]] = None,
) -> PipelineResult:
    if config.engine_mode() == config.ENGINE_LOCAL:
        from . import pipeline as local_pipeline

        return local_pipeline.run(
            loaded,
            mode=mode,
            prompt=prompt,
            selection=selection,
            max_layers=max_layers,
            want_text=want_text,
            force_cloud_fill=force_cloud_fill,
            allow_cloud=allow_cloud,
            should_cancel=should_cancel,
        )
    from . import pipeline_cloud

    return pipeline_cloud.run(
        loaded,
        mode=mode,
        prompt=prompt,
        selection=selection,
        max_layers=max_layers,
        want_text=want_text,
        force_cloud_fill=force_cloud_fill,
        allow_cloud=allow_cloud,
        should_cancel=should_cancel,
        job=job,
        steps=steps,
    )
