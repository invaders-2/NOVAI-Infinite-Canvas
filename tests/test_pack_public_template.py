#!/usr/bin/env python3
"""公共模板素材打包工具 tests：临时 repo root 真跑 --write，再跑 --verify 正负例。"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from PIL import Image, ImageDraw, ImageOps

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "tools" / "pack_public_template.py"
REAL_TEMPLATES = ROOT / "web" / "src" / "pages" / "home" / "publicTemplates.json"
RUNTIME_KEYS = {"taskId", "err", "errCode", "runId", "remote", "splitPending"}

TABLE_COLUMNS = ["Look", "造型", "场景", "光线"]
TABLE_ROWS = [
    ["LOOK 01", "长大衣", "混凝土长廊", "北向天光"],
    ["LOOK 02", "风衣", "洞石中庭", "斜射硬光"],
    ["LOOK 03", "夹克", "石板露台", "蓝调逆光"],
    ["LOOK 04", "手袋短靴", "无缝纸石块", "高位单灯"],
]


def _run_script(*args: str, timeout: int = 180) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def _verify(templates_path: Path, root: Path) -> subprocess.CompletedProcess:
    return _run_script("--verify", "--templates", str(templates_path), "--root", str(root), timeout=120)


def _make_picture(dest: Path, size: tuple[int, int], palette: tuple[tuple[int, int, int], ...]) -> None:
    width, height = size
    grad = ImageOps.colorize(Image.linear_gradient("L").resize((width, height)), black=palette[0], white=palette[1])
    draw = ImageDraw.Draw(grad)
    draw.ellipse((int(width * 0.12), int(height * 0.18), int(width * 0.55), int(height * 0.62)), fill=palette[2])
    draw.rectangle((int(width * 0.55), int(height * 0.48), int(width * 0.86), int(height * 0.82)), fill=palette[3])
    if dest.suffix.lower() in (".jpg", ".jpeg"):
        grad.save(dest, "JPEG", quality=92)
    else:
        grad.save(dest, "PNG")


def _find_ffmpeg() -> str | None:
    found = shutil.which("ffmpeg")
    if found:
        return found
    fallback = Path("/opt/homebrew/bin/ffmpeg")
    return str(fallback) if fallback.is_file() else None


def _make_test_video(dest: Path) -> None:
    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        pytest.skip("环境没有 ffmpeg，跳过视频打包检查")
    proc = subprocess.run(
        [
            ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=2",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", str(dest),
        ],
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert proc.returncode == 0, "ffmpeg 生成测试视频失败: " + proc.stderr
    assert dest.is_file() and dest.stat().st_size > 0


def _minimal_templates() -> dict:
    return {
        "version": 2,
        "cats": ["全部", "测试分类"],
        "templates": [
            {
                "id": "demo-id",
                "title": "演示模板原标题",
                "cat": "测试分类",
                "desc": "演示模板原描述",
                "media": "",
                "video": "",
                "hasRealAssets": False,
                "agent": "演示模板原 agent 指令",
                "toast": "演示模板原 toast 文案",
                "doc": {
                    "nodes": [
                        {"id": "demo_guide", "kind": "text", "x": 0, "y": 0, "w": 280, "h": 180, "title": "原说明", "text": "原默认文案", "prompt": "@{demo_table} 参考构图", "data": {"slot": "brief"}},
                        {"id": "demo_table", "kind": "table", "x": 320, "y": 0, "w": 400, "h": 200, "title": "原表格", "text": "", "prompt": "", "table": {"title": "原表格", "columns": ["A", "B"], "rows": [["1", "2"]]}},
                    ],
                    "edges": [{"id": "demo_guide>demo_table", "from": "demo_guide", "to": "demo_table"}],
                },
            },
            {
                "id": "other-id",
                "title": "其它模板",
                "cat": "测试分类",
                "desc": "其它模板描述",
                "media": "",
                "video": "",
                "hasRealAssets": False,
                "agent": "其它 agent",
                "toast": "其它 toast",
                "doc": {
                    "nodes": [{"id": "only", "kind": "text", "x": 0, "y": 0, "w": 200, "h": 100, "title": "唯一", "text": "不变", "prompt": ""}],
                    "edges": [],
                },
            },
        ],
    }


def _iter_keys(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if isinstance(key, str):
                yield key
            yield from _iter_keys(item)
    elif isinstance(value, list):
        for item in value:
            yield from _iter_keys(item)


def _build_canvas_source(image_a: Path, image_b: Path, video_path: Path | None) -> tuple[dict, list[tuple[str, str]], list[str]]:
    nodes = []
    nodes.append({
        "id": "guide", "kind": "text", "x": 0, "y": 0, "w": 260, "h": 160,
        "title": "说明文本", "text": "测试说明", "prompt": "以 @{img_a} 与 @{lookbook_table} 为准",
        "remote": "http://127.0.0.1:59999/DIRTY_GUIDE_REMOTE",
        "data": {"slot": "brief"},
    })
    nodes.append({
        "id": "stack", "kind": "group", "x": 0, "y": 200, "w": 300, "h": 280,
        "title": "参考堆叠", "children": ["img_a", "img_b"], "taskId": "DIRTY_STACK_TASK",
        "splitPending": True, "data": {"stack": True, "color": "#112233", "runId": "DIRTY_STACK_DATA_RUN"},
    })
    if video_path is not None:
        nodes.append({
            "id": "clip", "kind": "video", "x": 360, "y": 0, "w": 320, "h": 180,
            "title": "视频镜头", "text": "", "prompt": "", "errCode": "DIRTY_CLIP_ERRCODE",
            "runId": "DIRTY_CLIP_RUN", "splitPending": True,
            "data": {"gen": {"prompt": "", "params": {"ratio": "16:9", "mode": "首帧"}, "hist": [{"url": str(video_path), "taskId": "DIRTY_CLIP_HIST_TASK"}], "hi": 0}},
        })
    nodes.append({
        "id": "img_a", "kind": "image", "x": 0, "y": 520, "w": 240, "h": 180,
        "title": "图片 A", "text": "", "prompt": "", "taskId": "DIRTY_IMG_TASK", "err": "DIRTY_IMG_ERR",
        "remote": "DIRTY_IMG_REMOTE", "asset": str(image_a), "cover": str(image_a),
        "data": {"taskId": "DIRTY_IMG_DATA_TASK", "note": "本地素材 " + str(image_a),
                 "gen": {"taskId": "DIRTY_IMG_GEN_TASK", "prompt": "", "params": {"ratio": "3:4"},
                         "hist": [{"url": str(image_a), "frame": str(image_a), "runId": "DIRTY_HIST_RUN"}], "hi": 0, "splitPending": True}},
    })
    nodes.append({
        "id": "img_b", "kind": "image", "x": 280, "y": 520, "w": 240, "h": 260,
        "title": "图片 B", "text": "", "prompt": "", "errCode": "DIRTY_IMG2_ERRCODE", "splitPending": True,
        "data": {"gen": {"prompt": "", "params": {"ratio": "3:4"}, "hist": [{"url": str(image_b), "frame": str(image_b)}], "hi": 0}},
    })
    nodes.append({
        "id": "lookbook_table", "kind": "table", "x": 720, "y": 0, "w": 680, "h": 280,
        "title": "测试企划表", "text": "", "prompt": "", "taskId": "DIRTY_TABLE_TASK", "err": "DIRTY_TABLE_ERR",
        "splitPending": False, "data": {"taskId": "DIRTY_TABLE_DATA_TASK", "splitPending": True},
        "table": {"title": "测试企划表", "columns": list(TABLE_COLUMNS), "rows": [list(r) for r in TABLE_ROWS]},
    })
    edges = [{"id": "e_guide_table", "from": "guide", "to": "lookbook_table"}, {"id": "e_img_a_table", "from": "img_a", "to": "lookbook_table"}]
    if video_path is not None:
        edges.append({"id": "e_img_a_clip", "from": "img_a", "to": "clip"})
        edges.append({"id": "e_clip_table", "from": "clip", "to": "lookbook_table"})
    doc = {
        "nodes": nodes, "edges": edges,
        "runId": "DIRTY_DOC_RUN", "errCode": "DIRTY_DOC_ERRCODE",
    }
    source = {"taskId": "DIRTY_TOP_TASK", "err": {"message": "DIRTY_TOP_ERR"}, "splitPending": True, "doc": doc}
    expected_pairs = [(e["from"], e["to"]) for e in edges]
    markers = [
        "DIRTY_TOP_TASK", "DIRTY_TOP_ERR", "DIRTY_DOC_RUN", "DIRTY_DOC_ERRCODE", "DIRTY_GUIDE_REMOTE",
        "DIRTY_STACK_TASK", "DIRTY_STACK_DATA_RUN", "DIRTY_CLIP_ERRCODE", "DIRTY_CLIP_RUN", "DIRTY_CLIP_HIST_TASK",
        "DIRTY_IMG_TASK", "DIRTY_IMG_ERR", "DIRTY_IMG_REMOTE", "DIRTY_IMG_DATA_TASK", "DIRTY_IMG_GEN_TASK",
        "DIRTY_HIST_RUN", "DIRTY_IMG2_ERRCODE", "DIRTY_TABLE_TASK", "DIRTY_TABLE_ERR", "DIRTY_TABLE_DATA_TASK",
    ]
    return source, expected_pairs, markers


def _make_temp_repo(tmp_path: Path) -> tuple[Path, Path, dict]:
    repo_root = tmp_path / "temp-repo"
    templates_path = repo_root / "web" / "src" / "pages" / "home" / "publicTemplates.json"
    templates_path.parent.mkdir(parents=True, exist_ok=True)
    original = _minimal_templates()
    templates_path.write_text(json.dumps(original, ensure_ascii=False, indent=2), encoding="utf-8")
    return repo_root, templates_path, original


def test_pack_writes_sanitized_doc_and_assets(tmp_path: Path) -> None:
    repo_root, templates_path, original = _make_temp_repo(tmp_path)
    src_dir = tmp_path / "source"
    src_dir.mkdir()
    assets_root = tmp_path / "assets-root"
    assets_root.mkdir()
    image_a = src_dir / "a-wide.png"
    image_b = src_dir / "b-portrait.jpg"
    _make_picture(image_a, (1600, 900), ((28, 40, 60), (210, 190, 160), (180, 80, 60), (80, 120, 100)))
    _make_picture(image_b, (1000, 1500), ((40, 20, 50), (230, 210, 180), (160, 60, 90), (60, 110, 150)))
    video_path = src_dir / "clip.mp4" if _find_ffmpeg() else None
    if video_path is not None:
        _make_test_video(video_path)

    source, expected_pairs, markers = _build_canvas_source(image_a, image_b, video_path)
    source_path = src_dir / "canvas-source.json"
    source_path.write_text(json.dumps(source, ensure_ascii=False, indent=2), encoding="utf-8")

    proc = _run_script(
        "--id", "demo-id", "--source", str(source_path),
        "--assets-root", str(assets_root), "--root", str(repo_root), "--write",
    )
    assert proc.returncode == 0, "pack 应 exit 0:\nSTDOUT:\n" + proc.stdout + "\nSTDERR:\n" + proc.stderr
    assert "已写入模板 demo-id" in proc.stdout
    assert "来源节点 img_b" in proc.stdout

    raw_after = templates_path.read_text(encoding="utf-8")
    updated = json.loads(raw_after)
    assert updated["version"] == 2
    assert updated["cats"] == original["cats"]
    entry = updated["templates"][0]
    original_entry = original["templates"][0]
    for key in ("id", "title", "cat", "desc", "agent", "toast"):
        assert entry[key] == original_entry[key], "模板元数据不应变化: " + key
    assert updated["templates"][1] == original["templates"][1]
    assert entry["media"] == "/static/templates/demo-id/cover.jpg"
    assert entry["video"] == ""
    assert entry["hasRealAssets"] is True

    output_dir = repo_root / "static" / "templates" / "demo-id"
    cover_path = output_dir / "cover.jpg"
    assert cover_path.is_file() and cover_path.stat().st_size > 0
    assert cover_path.stat().st_size <= 160 * 1024
    with Image.open(cover_path) as im:
        assert im.format == "JPEG"
        assert im.size == (720, 960)
        assert im.mode == "RGB"
        assert len(im.getexif()) == 0
        assert not im.info.get("icc_profile")
        im.load()

    doc = entry["doc"]
    expected_ids = ["guide", "stack", "clip", "img_a", "img_b", "lookbook_table"] if video_path is not None else ["guide", "stack", "img_a", "img_b", "lookbook_table"]
    assert [n["id"] for n in doc["nodes"]] == expected_ids
    assert [(e["from"], e["to"]) for e in doc["edges"]] == expected_pairs
    by_id = {n["id"]: n for n in doc["nodes"]}
    prefix = "/static/templates/demo-id/"
    media_nodes = [n for n in doc["nodes"] if n["kind"] in ("image", "video")]
    assert {n["id"] for n in media_nodes} == ({"clip", "img_a", "img_b"} if video_path is not None else {"img_a", "img_b"})
    for node in media_nodes:
        gen = node["data"]["gen"]
        hist0 = gen["hist"][0]
        urls = [node["cover"], node["asset"], hist0["url"], hist0["frame"]]
        for url in urls:
            assert isinstance(url, str) and url.startswith(prefix), "媒体地址应在模板静态目录: " + repr(url)
            target = repo_root / url.lstrip("/")
            assert target.is_file() and target.stat().st_size > 0, "输出资源文件应存在且非空: " + url
        if node["kind"] == "image":
            assert node["cover"] == node["asset"] == hist0["url"] == hist0["frame"]
            with Image.open(repo_root / node["asset"].lstrip("/")) as im:
                assert im.format == "JPEG"
                assert max(im.size) <= 1440, "图片长边应 <= 1440，实际 " + str(im.size)
        else:
            assert node["asset"].endswith(".mp4") and node["cover"].endswith(".jpg")
            assert hist0["url"] == node["asset"] and hist0["frame"] == node["cover"]
            assert (repo_root / node["asset"].lstrip("/")).stat().st_size > 0
            with Image.open(repo_root / node["cover"].lstrip("/")) as im:
                assert max(im.size) <= 1440, "视频海报长边应 <= 1440"

    stack = by_id["stack"]
    assert stack["kind"] == "group" and stack["data"]["stack"] is True
    assert stack["data"]["color"] == "#112233"
    assert stack["children"] == ["img_a", "img_b"]
    table = by_id["lookbook_table"]
    assert table["kind"] == "table"
    assert table["table"]["columns"] == TABLE_COLUMNS
    assert table["table"]["rows"] == TABLE_ROWS
    assert len(table["table"]["columns"]) == 4 and len(table["table"]["rows"]) == 4
    assert len(table["table"]["rows"][0]) == 4 and len(table["table"]["rows"][3]) == 4

    all_keys = set(_iter_keys(updated))
    assert not (all_keys & RUNTIME_KEYS), "运行态脏字段应全部移除: " + repr(all_keys & RUNTIME_KEYS)
    for marker in markers:
        assert marker not in raw_after, "脏字段值不应出现在写回的 JSON: " + marker
    for local_path in (image_a, image_b, video_path, src_dir, tmp_path):
        if local_path is not None:
            assert str(local_path) not in raw_after, "本机绝对路径不应出现在写回的 JSON: " + str(local_path)
    assert "file://" not in raw_after

    verify_proc = _verify(templates_path, repo_root)
    assert verify_proc.returncode == 0, "写回后的临时模板应通过 --verify:\n" + verify_proc.stdout + "\n" + verify_proc.stderr
    assert "PASS" in verify_proc.stdout


def test_verify_real_templates_passes() -> None:
    proc = subprocess.run([sys.executable, str(SCRIPT), "--verify"], cwd=str(ROOT), capture_output=True, text=True, timeout=120)
    assert proc.returncode == 0, proc.stdout + "\n" + proc.stderr
    assert "PASS" in proc.stdout
    assert "10 模板" in proc.stdout


def test_verify_rejects_dangling_mention(tmp_path: Path) -> None:
    data = json.loads(REAL_TEMPLATES.read_text(encoding="utf-8"))
    node = next(n for t in data["templates"] for n in t["doc"]["nodes"] if n.get("prompt"))
    node["prompt"] = node["prompt"] + " @{ghost_node}"
    bad = tmp_path / "bad-mention.json"
    bad.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    proc = _verify(bad, ROOT)
    combined = proc.stdout + proc.stderr
    assert proc.returncode != 0, "悬空 @ 引用应导致 --verify 失败"
    assert "ghost_node" in combined
    assert ("悬空" in combined) or ("不存在" in combined) or ("引用" in combined)


def test_verify_rejects_forbidden_url(tmp_path: Path) -> None:
    data = json.loads(REAL_TEMPLATES.read_text(encoding="utf-8"))
    node = next(n for t in data["templates"] for n in t["doc"]["nodes"] if n.get("prompt"))
    node["prompt"] = node["prompt"] + " https://example.com/x.png"
    bad = tmp_path / "bad-url.json"
    bad.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    proc = _verify(bad, ROOT)
    combined = proc.stdout + proc.stderr
    assert proc.returncode != 0, "含 http(s) 链接应导致 --verify 失败"
    assert "http" in combined
    assert "禁止" in combined


def test_verify_rejects_inconsistent_real_assets_flag(tmp_path: Path) -> None:
    data = json.loads(REAL_TEMPLATES.read_text(encoding="utf-8"))
    data["templates"][0]["hasRealAssets"] = True
    data["templates"][0]["media"] = ""
    bad = tmp_path / "bad-assets-flag.json"
    bad.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    proc = _verify(bad, ROOT)
    combined = proc.stdout + proc.stderr
    assert proc.returncode != 0, "hasRealAssets=true 但 media 为空应导致 --verify 失败"
    assert ("hasRealAssets" in combined) or ("不一致" in combined)


def test_verify_rejects_missing_media_file(tmp_path: Path) -> None:
    data = json.loads(REAL_TEMPLATES.read_text(encoding="utf-8"))
    data["templates"][0]["media"] = "/static/templates/lookbook-suite/nonexistent-cover.jpg"
    bad = tmp_path / "bad-missing-cover.json"
    bad.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    proc = _verify(bad, ROOT)
    combined = proc.stdout + proc.stderr
    assert proc.returncode != 0, "media 指向不存在封面应导致 --verify 失败"
    assert "不存在" in combined



def _build_real_canvas_shape_source(image_a: Path, image_b: Path) -> dict:
    """贴近 data/canvases/<id>.json：顶层缺 title/prompt/params/text/table，且带悬空 children / 多版本 hist / sourceId。"""
    return {
        "doc": {
            "nodes": [
                {
                    "id": "guide", "kind": "text", "x": 0, "y": 0, "w": 280, "h": 180,
                    "text": "指导标题（真实画布顶层 text 只是标题）",
                    "data": {"slot": "brief", "gen": {"title": "真实指导标题", "prompt": "依 @{img_main} 出图", "params": {"output": "text"},
                             "hist": [{"text": "旧版正文"}, {"text": "当前正文"}], "hi": 1}},
                },
                {
                    "id": "img_main", "kind": "image", "x": 0, "y": 220, "w": 240, "h": 180,
                    "data": {"slot": "ref", "gen": {"title": "真实图片标题", "prompt": "图片提示词", "params": {"ratio": "3:4"},
                             "hist": [{"url": str(image_a), "w": 1600, "h": 900}, {"url": str(image_b), "w": 1000, "h": 1500}], "hi": 1}},
                },
                {
                    "id": "stack", "kind": "group", "x": 0, "y": 420, "w": 300, "h": 280,
                    "title": "", "text": "真实堆叠",
                    "children": ["img_main", "ghost_child", "img_main", "stack"],
                    "data": {"stack": True, "slot": "ref"},
                },
                {
                    "id": "tbl", "kind": "table", "x": 400, "y": 0, "w": 480, "h": 220,
                    "text": "旧表格文字",
                    "data": {"table": {"title": "真实企划表", "columns": ["甲", "乙"], "rows": [["一", "二"], ["三", "四"]], "sourceId": "guide"}},
                },
            ],
            "edges": [{"id": "e_guide_tbl", "from": "guide", "to": "tbl"}],
        }
    }


def test_pack_real_canvas_shape_lifts_top_level_fields(tmp_path: Path) -> None:
    repo_root, templates_path, original = _make_temp_repo(tmp_path)
    src_dir = tmp_path / "source"
    src_dir.mkdir()
    image_a = src_dir / "shape-a-wide.png"
    image_b = src_dir / "shape-b-portrait.png"
    _make_picture(image_a, (1600, 900), ((28, 40, 60), (210, 190, 160), (180, 80, 60), (80, 120, 100)))
    _make_picture(image_b, (1200, 1800), ((40, 20, 50), (230, 210, 180), (160, 60, 90), (60, 110, 150)))
    source = _build_real_canvas_shape_source(image_a, image_b)
    source_path = src_dir / "real-canvas.json"
    source_path.write_text(json.dumps(source, ensure_ascii=False, indent=2), encoding="utf-8")
    before = templates_path.read_text(encoding="utf-8")

    proc = _run_script(
        "--id", "demo-id", "--source", str(source_path),
        "--assets-root", str(tmp_path), "--root", str(repo_root), "--write",
    )
    assert proc.returncode == 0, "real-canvas shape pack 应 exit 0:\nSTDOUT:\n" + proc.stdout + "\nSTDERR:\n" + proc.stderr
    assert "slots:" in proc.stdout and "guide:brief" in proc.stdout and "img_main:ref" in proc.stdout, proc.stdout
    updated = json.loads(templates_path.read_text(encoding="utf-8"))
    assert templates_path.read_text(encoding="utf-8") != before
    doc = updated["templates"][0]["doc"]
    by_id = {n["id"]: n for n in doc["nodes"]}

    guide = by_id["guide"]
    assert guide["title"] == "真实指导标题", "title 应回退 data.gen.title"
    assert guide["prompt"] == "依 @{img_main} 出图", "prompt 应回退 data.gen.prompt"
    assert guide["text"] == "当前正文", "text 应取 data.gen.hist[hi].text"
    assert guide["params"] == {"output": "text"}, "params 应回退 data.gen.params"
    assert guide["data"]["gen"]["hist"] == [{"text": "当前正文"}] and guide["data"]["gen"]["hi"] == 0
    assert guide["data"]["slot"] == "brief", "data.slot 必须保留"

    img = by_id["img_main"]
    assert img["title"] == "真实图片标题" and img["prompt"] == "图片提示词"
    assert img["params"] == {"ratio": "3:4"}
    assert img["data"]["slot"] == "ref"
    assert isinstance(img.get("cover"), str) and img["cover"].startswith("/static/templates/demo-id/")
    assert len(img["data"]["gen"]["hist"]) == 1, "_rewrite_hist 只保留当前一条"
    hist0 = img["data"]["gen"]["hist"][0]
    assert isinstance(hist0, dict) and hist0, "历史不能是空对象"
    assert hist0["url"].startswith("/static/templates/demo-id/")
    assert hist0.get("w") == 1000 and hist0.get("h") == 1500, "应选 hi=1 的那一版历史"
    assert img["data"]["gen"]["hi"] == 0
    from PIL import Image as _PILImage
    with _PILImage.open(repo_root / img["asset"].lstrip("/")) as im:
        assert im.size == (960, 1440), "应选 hi=1 的 1200x1800 源图并缩到长边 1440"
    for node in doc["nodes"]:
        hist = (node.get("data") or {}).get("gen", {}).get("hist")
        if isinstance(hist, list):
            assert all(isinstance(item, dict) and item for item in hist), "不准留空 {} 历史项"

    stack = by_id["stack"]
    assert stack["title"] == "真实堆叠", "group title 应回退 raw.text"
    assert stack["children"] == ["img_main"], "children 应过滤悬空 / 去重 / 排除自身: " + repr(stack["children"])
    assert stack["data"]["stack"] is True and stack["data"]["slot"] == "ref"

    tbl = by_id["tbl"]
    assert tbl["title"] == "真实企划表", "table title 应回退 data.table.title"
    assert tbl["table"]["columns"] == ["甲", "乙"] and tbl["table"]["rows"] == [["一", "二"], ["三", "四"]]
    assert "sourceId" not in tbl["table"], "顶层 table.sourceId 应删除"
    assert "sourceId" not in (tbl.get("data") or {}).get("table", {}), "data.table.sourceId 应同步删除"

    verify_proc = _verify(templates_path, repo_root)
    assert verify_proc.returncode == 0, "提升后的打包产物应立刻通过 --verify:\n" + verify_proc.stdout + "\n" + verify_proc.stderr


def test_write_rejects_dangling_mention_without_touching_templates(tmp_path: Path) -> None:
    repo_root, templates_path, original = _make_temp_repo(tmp_path)
    src_dir = tmp_path / "source"
    src_dir.mkdir()
    image_a = src_dir / "bad-mention.png"
    _make_picture(image_a, (800, 600), ((28, 40, 60), (210, 190, 160), (180, 80, 60), (80, 120, 100)))
    source = {"doc": {"nodes": [
        {"id": "t", "kind": "text", "x": 0, "y": 0, "w": 280, "h": 180, "title": "说明", "text": "看 @{ghost_node}", "prompt": ""},
        {"id": "im", "kind": "image", "x": 0, "y": 200, "w": 240, "h": 180, "title": "图", "prompt": "", "asset": str(image_a), "cover": str(image_a),
         "data": {"gen": {"prompt": "", "params": {"ratio": "1:1"}, "hist": [{"url": str(image_a)}], "hi": 0}}},
    ], "edges": []}}
    source_path = src_dir / "bad-mention.json"
    source_path.write_text(json.dumps(source, ensure_ascii=False, indent=2), encoding="utf-8")
    before = templates_path.read_text(encoding="utf-8")
    proc = _run_script("--id", "demo-id", "--source", str(source_path), "--root", str(repo_root), "--write")
    combined = proc.stdout + proc.stderr
    assert proc.returncode != 0, "悬空 @ 引用打包应被拒绝"
    assert "ghost_node" in combined, combined
    assert templates_path.read_text(encoding="utf-8") == before, "失败时 publicTemplates.json 不应被改动"
    assert not (repo_root / "static" / "templates" / "demo-id").exists(), "失败时不应复制静态产物"



def test_pack_refuses_prewrite_verify_failure(tmp_path: Path) -> None:
    repo_root, templates_path, original = _make_temp_repo(tmp_path)
    bad = json.loads(templates_path.read_text(encoding="utf-8"))
    bad["templates"][0]["cat"] = "不存在的分类"
    templates_path.write_text(json.dumps(bad, ensure_ascii=False, indent=2), encoding="utf-8")
    before = templates_path.read_text(encoding="utf-8")
    src_dir = tmp_path / "source"
    src_dir.mkdir()
    image_a = src_dir / "verify-check-a.png"
    image_b = src_dir / "verify-check-b.png"
    _make_picture(image_a, (800, 600), ((28, 40, 60), (210, 190, 160), (180, 80, 60), (80, 120, 100)))
    _make_picture(image_b, (600, 800), ((40, 20, 50), (230, 210, 180), (160, 60, 90), (60, 110, 150)))
    source = _build_real_canvas_shape_source(image_a, image_b)
    source_path = src_dir / "verify-bad-template-source.json"
    source_path.write_text(json.dumps(source, ensure_ascii=False, indent=2), encoding="utf-8")

    args = ["--id", "demo-id", "--source", str(source_path), "--root", str(repo_root)]
    write_proc = _run_script(*args, "--write")
    combined = write_proc.stdout + write_proc.stderr
    assert write_proc.returncode != 0, combined
    assert ("verify" in combined) or ("自检" in combined), combined
    assert templates_path.read_text(encoding="utf-8") == before, "verify 失败时 publicTemplates.json 不应被改"
    assert not (repo_root / "static" / "templates" / "demo-id").exists(), "verify 失败时不应复制静态产物"

    dry_proc = _run_script(*args)
    dry_combined = dry_proc.stdout + dry_proc.stderr
    assert dry_proc.returncode != 0, "dry-run 也要跑自检并拒绝: " + dry_combined
    assert ("verify" in dry_combined) or ("自检" in dry_combined), dry_combined
    assert templates_path.read_text(encoding="utf-8") == before
