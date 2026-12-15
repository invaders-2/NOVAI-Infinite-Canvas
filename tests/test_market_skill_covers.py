# -*- coding: utf-8 -*-
"""2026-12-15 技能封面换新：31 张封面 + 5 个封面视频的素材守卫。

生成记录：tools/market-art/skill_covers_1215.json（Nano Banana 3 4:3 2K / Seedance 2.5 1080p 5s）。
画法沿用 agy 的公共模板（novai-client/web/src/pages/home/publicTemplates.json）。
"""
import json
import struct
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
COVERS = ROOT / 'static' / 'store' / 'covers'
PROMPTS = json.loads((ROOT / 'tools' / 'market-art' / 'skill_covers_1215.json').read_text(encoding='utf-8'))
NAMES = [item['name'] for item in PROMPTS['prompts']]
VIDEO_NAMES = ('hypit', 'depth-motion', 'fashion-editorial-director', 'frontend-design', 'product-motion-recast')
TEMPLATES = {'lookbook-suite', 'editorial-shoe-swap', 'contact-sheet', 'editorial-lighting', 'magazine-spread',
             'studio-archive', 'still-life-campaign', 'lookbook-film', 'fashion-reel-relay', 'season-matrix'}


def _mp4_dims_dur(data):
    i = data.find(b'tkhd')
    assert i >= 0
    v = data[i + 4]
    end = i + (100 if v == 1 else 88)
    w = int.from_bytes(data[end - 8:end - 4], 'big') / 65536.0
    h = int.from_bytes(data[end - 4:end], 'big') / 65536.0
    j = data.find(b'mvhd')
    assert j >= 0
    mv = data[j + 4]
    if mv == 1:
        timescale = int.from_bytes(data[j + 24:j + 28], 'big')
        dur = int.from_bytes(data[j + 28:j + 36], 'big')
    else:
        timescale = int.from_bytes(data[j + 16:j + 20], 'big')
        dur = int.from_bytes(data[j + 20:j + 24], 'big')
    return w, h, dur / float(timescale)


def test_prompt_record_has_31_skills_and_template_styles():
    assert len(NAMES) == 31 and len(set(NAMES)) == 31
    for item in PROMPTS['prompts']:
        assert item['template'] in TEMPLATES, item['name']
        assert len(item['prompt']) > 30
    assert set(PROMPTS['video_prompts']) == set(VIDEO_NAMES)


def test_31_wide_and_square_covers_are_1600x1200_and_800x800():
    for name in NAMES:
        wide = COVERS / ('gen-%s.webp' % name)
        sq = COVERS / ('gen-%s-sq.webp' % name)
        assert wide.is_file() and sq.is_file(), name
        with Image.open(wide) as im:
            assert im.size == (1600, 1200), (name, im.size)
        with Image.open(sq) as im:
            assert im.size == (800, 800), (name, im.size)


def test_five_cover_videos_are_h264_1600x1200_about_5s():
    for name in VIDEO_NAMES:
        p = COVERS / ('gen-%s.mp4' % name)
        data = p.read_bytes()
        assert len(data) > 200_000, name
        w, h, dur = _mp4_dims_dur(data)
        assert (round(w), round(h)) == (1600, 1200), (name, w, h)
        assert 4.9 <= dur <= 5.2, (name, dur)
        assert b'avc1' in data, name + ' 应为 H.264（浏览器兼容）'


def test_builtin_cover_urls_carry_mtime_version():
    from server.routes import store
    u = store.builtin_cover_url('hypit')
    assert u.startswith('/static/store/covers/gen-hypit.webp?v='), u
    v = store.builtin_cover_video_url('hypit')
    assert v.startswith('/static/store/covers/gen-hypit.mp4?v='), v
    assert store.builtin_cover_url('no-such-skill') == ''
