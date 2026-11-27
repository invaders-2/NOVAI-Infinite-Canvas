#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""造 30 张可辨识商品图（SKU-A001..A030），用于任务③「授权文件夹批量抠图换白底」。

刻意做成「非白底 + 有阴影 + 有货号标签」的棚拍风格：背景是浅灰渐变（便于验证换白底前后差异），
商品形状/颜色各不相同、图上带自己的货号，抠图后能逐张对上号。
"""
from __future__ import annotations

DATA_ROOT = os.environ.get("NOVAI_DATA_ROOT", "/tmp/novai-rerun")
REAL_ROOT = os.environ.get("NOVAI_REAL_ROOT", "/tmp/novai-real")

import colorsys
import os
import sys

from PIL import Image, ImageDraw, ImageFont

OUT = sys.argv[1] if len(sys.argv) > 1 else "REAL_ROOT/folder-30"
SIZE = 900
SHAPES = ("bottle", "box", "bag", "mug", "tube", "jar")


def font(size):
    for path in ("/System/Library/Fonts/Supplemental/Arial Bold.ttf",
                 "/System/Library/Fonts/Helvetica.ttc",
                 "/System/Library/Fonts/Supplemental/Arial.ttf"):
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except OSError:
                continue
    return ImageFont.load_default()


def bg(size):
    """浅灰棚拍背景：径向渐变 + 轻微暗角，绝不是纯白。"""
    img = Image.new("RGB", (size, size), (226, 226, 229))
    px = img.load()
    cx = cy = size / 2
    maxd = (2 ** 0.5) * size / 2
    for y in range(0, size, 3):
        for x in range(0, size, 3):
            d = ((x - cx) ** 2 + (y - cy) ** 2) ** 0.5 / maxd
            v = int(232 - 26 * d ** 1.6)
            for dy in range(3):
                for dx in range(3):
                    if x + dx < size and y + dy < size:
                        px[x + dx, y + dy] = (v, v, min(255, v + 3))
    return img


def product_color(i):
    h = (i * 0.137) % 1.0
    r, g, b = colorsys.hsv_to_rgb(h, 0.55 + 0.2 * ((i % 3) / 2), 0.82)
    return int(r * 255), int(g * 255), int(b * 255)


def draw_product(draw, shape, cx, cy, color, sku, label_font):
    w, h = 300, 420
    if shape == "bottle":
        draw.rounded_rectangle([cx - w // 2 + 40, cy - h // 2, cx + w // 2 - 40, cy + h // 2],
                               radius=70, fill=color)
        draw.rounded_rectangle([cx - 45, cy - h // 2 - 70, cx + 45, cy - h // 2 + 20],
                               radius=22, fill=tuple(min(255, c + 25) for c in color))
        draw.ellipse([cx - 70, cy + h // 2 - 120, cx + 70, cy + h // 2 + 20],
                     fill=tuple(int(c * 0.82) for c in color))
    elif shape == "box":
        draw.rounded_rectangle([cx - w // 2, cy - h // 2 + 40, cx + w // 2, cy + h // 2],
                               radius=18, fill=color)
        draw.polygon([(cx - w // 2, cy - h // 2 + 40), (cx - w // 2 + 60, cy - h // 2 - 30),
                      (cx + w // 2 + 60, cy - h // 2 - 30), (cx + w // 2, cy - h // 2 + 40)],
                     fill=tuple(min(255, c + 30) for c in color))
        draw.rectangle([cx - w // 2, cy - 10, cx + w // 2, cy + 30],
                       fill=tuple(int(c * 0.75) for c in color))
    elif shape == "bag":
        draw.rounded_rectangle([cx - w // 2, cy - h // 2 + 30, cx + w // 2, cy + h // 2],
                               radius=26, fill=color)
        draw.arc([cx - 90, cy - h // 2 - 60, cx + 90, cy - h // 2 + 90], 200, 340, fill=color, width=16)
        draw.rounded_rectangle([cx - 150, cy + 40, cx + 150, cy + 150], radius=12,
                               fill=tuple(min(255, c + 40) for c in color))
    elif shape == "mug":
        draw.ellipse([cx - w // 2, cy - h // 2 + 60, cx + w // 2 - 60, cy + h // 2], fill=color)
        draw.ellipse([cx - w // 2 + 20, cy - h // 2 + 90, cx + w // 2 - 80, cy - h // 2 + 170],
                     fill=(245, 245, 246))
        draw.arc([cx + w // 2 - 120, cy - 90, cx + w // 2 + 30, cy + 110], 300, 60, fill=color, width=26)
    elif shape == "tube":
        draw.rounded_rectangle([cx - 120, cy - h // 2 + 80, cx + 120, cy + h // 2], radius=28, fill=color)
        draw.polygon([(cx - 90, cy - h // 2 + 80), (cx, cy - h // 2 + 10), (cx + 90, cy - h // 2 + 80)],
                     fill=tuple(min(255, c + 20) for c in color))
        draw.rounded_rectangle([cx - 60, cy + h // 2 - 40, cx + 60, cy + h // 2 + 10], radius=8,
                               fill=tuple(int(c * 0.7) for c in color))
    else:  # jar
        draw.ellipse([cx - w // 2, cy - h // 2 + 90, cx + w // 2, cy + h // 2], fill=color)
        draw.rectangle([cx - w // 2, cy - h // 2 + 60, cx + w // 2, cy + 40], fill=color)
        draw.rounded_rectangle([cx - w // 2 - 10, cy - h // 2 + 10, cx + w // 2 + 10, cy - h // 2 + 70],
                               radius=14, fill=tuple(min(255, c + 35) for c in color))
    # 货号贴纸（抠图后仍是商品的一部分，能逐张核对）
    tw, th = 250, 74
    tx, ty = cx - tw // 2, cy + h // 2 - 130
    draw.rounded_rectangle([tx, ty, tx + tw, ty + th], radius=14, fill=(252, 252, 248))
    draw.text((tx + 18, ty + 16), sku, font=label_font, fill=(28, 28, 32))


def main():
    os.makedirs(OUT, exist_ok=True)
    label_font = font(46)
    for i in range(1, 31):
        sku = "SKU-A%03d" % i
        shape = SHAPES[(i - 1) % len(SHAPES)]
        img = bg(SIZE)
        # 落地阴影
        shadow = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
        ImageDraw.Draw(shadow).ellipse([SIZE / 2 - 230, 660, SIZE / 2 + 230, 780], fill=(0, 0, 0, 60))
        img = Image.alpha_composite(img.convert("RGBA"), shadow).convert("RGB")
        draw = ImageDraw.Draw(img)
        draw_product(draw, shape, SIZE // 2, 420, product_color(i), sku, label_font)
        # 左上角货号水印（图片本身的元信息）
        draw.text((36, 30), sku, font=font(34), fill=(120, 120, 126))
        path = os.path.join(OUT, sku + ".jpg")
        img.save(path, quality=94)
        print("wrote", path)


if __name__ == "__main__":
    main()
