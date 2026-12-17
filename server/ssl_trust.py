# -*- coding: utf-8 -*-
"""统一标准库的默认 HTTPS 信任库（安装版里 OpenSSL 的编译默认证书路径不存在）。

macOS 的 PyInstaller 安装包里，libcrypto 的 OPENSSLDIR 是构建机的 python.org 路径
（/Library/Frameworks/Python.framework/Versions/3.11/etc/openssl），用户机器上没有；
urllib、websockets 这类用默认 SSLContext 的标准库调用会报
CERTIFICATE_VERIFY_FAILED: unable to get local issuer certificate。
随包已带 certifi 的 CA（requests 一直用它）；启动最早把 SSL_CERT_FILE 指过去，
之后所有默认 SSLContext 就都能加载 CA。用户自己设过 SSL_CERT_FILE 时不动。
"""
from __future__ import annotations

import os


def bootstrap() -> bool:
    """没有显式设置 SSL_CERT_FILE 时，指到随包 certifi 的 CA。返回是否做了设置。"""
    if (os.environ.get("SSL_CERT_FILE") or "").strip():
        return False
    try:
        import certifi
        path = certifi.where()
    except Exception:  # noqa: BLE001 - 没有 certifi 的环境维持系统默认
        return False
    if not path:
        return False
    os.environ["SSL_CERT_FILE"] = path
    return True
