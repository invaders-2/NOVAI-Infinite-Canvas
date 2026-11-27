#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把目录里的商品图拼成一张带货号标签的联络表（用于人工检查质量）。"""
import os
import sys
from PIL import Image, ImageDraw, ImageFont

src, dst = sys.argv[1], sys.argv[2]
files = sorted(f for f in os.listdir(src) if f.lower().endswith(('.jpg', '.png', '.jpeg')))
cols, cell = 6, 240
rows = (len(files) + cols - 1) // cols
sheet = Image.new("RGB", (cols * cell, rows * (cell + 22)), (250, 250, 250))
draw = ImageDraw.Draw(sheet)
try:
    font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial Bold.ttf", 15)
except OSError:
    font = ImageFont.load_default()
for i, name in enumerate(files):
    x, y = (i % cols) * cell, (i // cols) * (cell + 22)
    with Image.open(os.path.join(src, name)) as im:
        sheet.paste(im.convert("RGB").resize((cell, cell)), (x, y))
    draw.text((x + 4, y + cell + 2), os.path.splitext(name)[0], font=font, fill=(20, 20, 20))
sheet.save(dst)
print(dst, len(files))
