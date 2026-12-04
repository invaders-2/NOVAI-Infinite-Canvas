#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""HQT 定制版群晖网盘接入层。

对外提供：读素材（列表 / 详情 / 流式下载）、存素材（上传，重名自动加后缀）、
建文件夹、复制，以及受控地删除自己上传的文件（移入群晖回收站）。不提供改名、移动、
覆盖、改权限，也不提供删除别人上传文件的能力。
"""
from __future__ import annotations

from .client import (
    NasAuthError,
    NasDisabledError,
    NasNotFoundError,
    NasPermissionError,
    NasRangeError,
    NasStream,
    NasUnavailableError,
    NasWriteDisabledError,
    SynologyClient,
    get_client,
    guess_mime,
    is_video_path,
)
from .config import (
    DEFAULT_CACHE_DIR,
    DEFAULT_ROOT,
    NasConfig,
    NasConfigError,
    NasError,
    NasInvalidPathError,
    get_config,
    is_under_root,
    load_config,
    normalize_nas_path,
)
from .index import NasIndex, get_index
from .thumbs import NasThumbError, ThumbCache, get_thumb, is_supported_thumb_path

__all__ = [
    "DEFAULT_CACHE_DIR",
    "DEFAULT_ROOT",
    "NasAuthError",
    "NasConfig",
    "NasConfigError",
    "NasDisabledError",
    "NasError",
    "NasIndex",
    "NasInvalidPathError",
    "NasNotFoundError",
    "NasPermissionError",
    "NasRangeError",
    "NasStream",
    "NasThumbError",
    "NasUnavailableError",
    "NasWriteDisabledError",
    "SynologyClient",
    "ThumbCache",
    "get_client",
    "get_config",
    "get_index",
    "get_thumb",
    "guess_mime",
    "is_supported_thumb_path",
    "is_under_root",
    "is_video_path",
    "load_config",
    "normalize_nas_path",
]
