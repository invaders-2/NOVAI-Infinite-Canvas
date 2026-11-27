#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""造输入素材：① 的商品图节点用图、② 的参考视频（15 秒，棚拍运镜感）+ 产品图。

参考视频是用 ffmpeg 把几张商品图做成带运镜/转场的 15 秒短片（真实可解码、可被分镜分析），
不是随便一个占位文件。
"""
from __future__ import annotations

DATA_ROOT = os.environ.get("NOVAI_DATA_ROOT", "/tmp/novai-rerun")
REAL_ROOT = os.environ.get("NOVAI_REAL_ROOT", "/tmp/novai-real")

import os
import shutil
import subprocess
import sys

from PIL import Image

ASSETS = "REAL_ROOT/assets"
SRC = "REAL_ROOT/folder-30"
UP = os.path.join(ASSETS, "uploads")
OUT = "REAL_ROOT/inputs"


def prep():
    os.makedirs(UP, exist_ok=True)
    os.makedirs(OUT, exist_ok=True)
    # ① 商品图（用 SKU-A007 当「我的产品」）
    product = os.path.join(UP, "product_main_A007.png")
    Image.open(os.path.join(SRC, "SKU-A007.jpg")).convert("RGB").save(product)
    # ② 产品图（另一件）
    product2 = os.path.join(UP, "product_video_B012.png")
    Image.open(os.path.join(SRC, "SKU-A012.jpg")).convert("RGB").save(product2)
    return product, product2


def make_video():
    """15 秒竖屏参考视频：3 段商品镜头（推近 / 平移 / 环绕感），中间交叉淡化。"""
    frames = []
    for idx, sku in enumerate(("SKU-A017", "SKU-A021", "SKU-A025"), start=1):
        src = os.path.join(SRC, sku + ".jpg")
        dst = os.path.join(OUT, f"shot{idx}.png")
        Image.open(src).resize((1080, 1080)).save(dst)
        frames.append(dst)
    out = os.path.join(UP, "ref_video_15s.mp4")
    # 每段 5 秒；zoompan 做缓慢推近，xfade 交叉淡化
    cmd = [
        "ffmpeg", "-y",
        "-loop", "1", "-t", "6", "-i", frames[0],
        "-loop", "1", "-t", "6", "-i", frames[1],
        "-loop", "1", "-t", "6", "-i", frames[2],
        "-filter_complex",
        "[0:v]scale=1080:-1,zoompan=z='min(zoom+0.0009,1.18)':d=150:s=720x1280:fps=25,setsar=1[v0];"
        "[1:v]scale=1080:-1,zoompan=z='min(zoom+0.0011,1.2)':d=150:s=720x1280:fps=25,setsar=1[v1];"
        "[2:v]scale=1080:-1,zoompan=z='min(zoom+0.0008,1.16)':d=150:s=720x1280:fps=25,setsar=1[v2];"
        "[v0][v1]xfade=transition=fade:duration=0.8:offset=4.2[x1];"
        "[x1][v2]xfade=transition=fade:duration=0.8:offset=8.4,format=yuv420p[v]",
        "-map", "[v]", "-t", "15", "-r", "25", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        out,
    ]
    subprocess.run(cmd, check=True, capture_output=True)
    duration = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                               "-of", "default=nw=1:nk=1", out], capture_output=True, text=True).stdout.strip()
    print("video", out, "duration", duration)


if __name__ == "__main__":
    p1, p2 = prep()
    print("product image:", p1)
    print("product image 2:", p2)
    make_video()
