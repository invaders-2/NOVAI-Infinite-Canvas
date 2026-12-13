# -*- coding: utf-8 -*-
"""本地抠图 / 拆分图层「大依赖按需下载」接口。

- GET  /api/split/deps          缺哪些模块 / 已装哪些 / 预计下载体积（只算实际要下的）/ 下载源是否可用
- POST /api/split/deps/install  开始异步下载安装（幂等：已装直接 done，下载中直接返回进度）
- GET  /api/split/deps/status   轮询下载/安装进度

cv2 / onnxruntime 不随安装包分发，装到 <NOVAI_DATA_DIR>/pydeps；随包已带的 numpy/scipy
安装时跳过。失败只影响本地能力，不阻塞其它功能。
"""
from __future__ import annotations

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from server import pydeps

router = APIRouter(prefix="/api/split", tags=["split-deps"])

# 启动时把已装好的 <dataDir>/pydeps 注入 sys.path（拆分引擎懒加载，这里只加路径）。
pydeps.bootstrap()


@router.get("/deps")
def split_deps():
    return pydeps.status()


@router.post("/deps/install")
def split_deps_install():
    result = pydeps.start_install()
    if not result.get("ok"):
        return JSONResponse(status_code=409, content=result)
    return result


@router.get("/deps/status")
def split_deps_status():
    return {"ok": True, **pydeps.install_state(), **pydeps.module_state()}
