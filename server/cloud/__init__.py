#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Shotpad 云账号 / 积分（海外版阶段 2）。

网关与 APIMart 同协议（/v1/images/generations、/v1/tasks/{id}、/v1/uploads/* 等），
所以客户端不新写调用链路：把网关当成内置平台 novai-cloud（protocol=apimart）接进现有 provider 体系，
令牌只存在本机 DATA_DIR/cloud_account.json，前端只通过本机的 /api/cloud/* 读状态。

模块分工：
    account.py    令牌 / 模式 / 网关地址的本地状态（600、不进备份、不下发前端）
    client.py     账号接口的 httpx 客户端 + 错误映射（401 / 402 → 人话）
    routes.py     本机代理接口 /api/cloud/*
    community.py  云端社区代理 /api/cloud/community/*（发布打包上传 / 克隆下载还原）
    friends.py    云端好友代理 /api/cloud/friends/*、/api/cloud/presence/heartbeat
"""
from __future__ import annotations

from typing import Any

from fastapi import FastAPI

from server.cloud import account, client, routes  # noqa: F401

__all__ = ["account", "client", "install", "routes", "set_data_dir"]


def set_data_dir(path: str) -> None:
    account.set_data_dir(path)


def install(app: FastAPI) -> None:
    """只挂本机代理路由；平台/错误映射由 main.py 接。幂等。"""
    app.include_router(routes.router)
