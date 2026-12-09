# -*- coding: utf-8 -*-
"""【已下线 2026-12-09】拆分图层「大依赖按需下载」接口。

拆分 / 抠图 / 补背景改由云端第三方模型完成，客户端安装包不再按需下载
onnxruntime / cv2 / scipy / numpy，main.py 也不再 include 本 router。
文件保留只为回滚与历史参考，改动前先确认产品是否恢复本地拆分。

以下是下线前的行为说明：
拆分图层「大依赖按需下载」接口。

- GET  /api/split/deps          缺哪些模块 / 已装哪些 / 预计下载体积 / 下载源是否可用
- POST /api/split/deps/install  开始异步下载安装（幂等：已装直接 done，下载中直接返回进度）
- GET  /api/split/deps/status   轮询下载/安装进度

大依赖（numpy / scipy / cv2 / onnxruntime）不随安装包分发，装到
<NOVAI_DATA_DIR>/pydeps，只影响拆分图层，失败不会阻塞其它功能。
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
