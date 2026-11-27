#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""无头驱动「智能画布BEAT」UI：开画布、开助手面板、发指令、改节点、点执行生成、截图。

只连自己起的后端（默认 127.0.0.1:3942）。所有交互都是真实浏览器事件（鼠标 / 键盘 / 点击），
不调用内部 React 方法改状态（读状态只用来定位坐标与校验）。
"""
from __future__ import annotations

DATA_ROOT = os.environ.get("NOVAI_DATA_ROOT", "/tmp/novai-rerun")
REAL_ROOT = os.environ.get("NOVAI_REAL_ROOT", "/tmp/novai-real")

import json
import os
import time

from playwright.sync_api import sync_playwright

BASE = os.environ.get("NOVAI_BASE", "http://127.0.0.1:3942")
SHOTS = os.environ.get("NOVAI_SHOTS", "REAL_ROOT/shots")


class CanvasUI:
    def __init__(self, canvas_id: str, shot_dir: str = SHOTS, width: int = 1600, height: int = 1000):
        self.canvas_id = canvas_id
        self.shot_dir = shot_dir
        self.width, self.height = width, height
        self._pw = None
        self.browser = None
        self.page = None
        os.makedirs(shot_dir, exist_ok=True)

    # ---- 生命周期 ----------------------------------------------------
    def start(self, timeout_ms: int = 60000):
        self._pw = sync_playwright().start()
        self.browser = self._pw.chromium.launch(headless=True)
        self.page = self.browser.new_page(viewport={"width": self.width, "height": self.height})
        self.page.on("pageerror", lambda e: None)
        self.page.goto(f"{BASE}/static/canvas.html?canvas={self.canvas_id}",
                       wait_until="domcontentloaded", timeout=timeout_ms)
        self.page.wait_for_selector(".cn-root", timeout=timeout_ms)
        self.page.wait_for_function("() => !!window.__cn && !!window.__cn.state && window.__cn.state.loaded",
                                    timeout=timeout_ms)
        self.page.wait_for_timeout(1200)
        return self

    def close(self):
        try:
            if self.browser:
                self.browser.close()
        finally:
            if self._pw:
                self._pw.stop()

    def shot(self, name: str):
        path = os.path.join(self.shot_dir, name if name.endswith(".png") else name + ".png")
        self.page.screenshot(path=path)
        return path

    # ---- 助手面板 ----------------------------------------------------
    def open_agent(self):
        """面板收起时 #aSend 仍在 DOM 里（只是被移到视口外），所以看 store 的 agentOpen 判断。"""
        try:
            if self.page.evaluate("() => !!window.__cn?.state?.ui?.agentOpen"):
                return
        except Exception:
            pass
        orb = self.page.locator("#orb")
        if orb.count():
            orb.first.click()
        self.page.wait_for_selector("#aSend", timeout=15000)
        self.page.wait_for_timeout(900)
        self.page.wait_for_function("() => !!window.__cn?.state?.ui?.agentOpen", timeout=10000)

    def set_autonomy(self, label: str = "托管"):
        """展开 #aMode 档位菜单并点选（协作（默认）/ 自动推进 / 托管）。"""
        self.open_agent()
        cur = self.page.get_attribute("#aMode", "data-autonomy") or ""
        want = {"协作": "collab", "自动推进": "auto", "托管": "managed"}.get(label, label)
        if cur == want:
            return cur
        self.page.click("#aMode")
        self.page.wait_for_timeout(400)
        item = self.page.locator(f"text={label}").last
        item.click()
        self.page.wait_for_timeout(500)
        return self.page.get_attribute("#aMode", "data-autonomy")

    def send(self, text: str):
        self.open_agent()
        editor = self.page.locator(".pm-ed.ap2-md").first
        editor.click()
        self.page.wait_for_timeout(200)
        self.page.keyboard.type(text)
        self.page.wait_for_timeout(300)
        self.shot("_draft")
        send_btn = self.page.locator("#aSend").first
        send_btn.click()
        self.page.wait_for_timeout(800)

    def busy(self) -> bool:
        try:
            return (self.page.get_attribute("#aSend", "aria-label") or "") == "停止"
        except Exception:
            return False

    def panel_text(self) -> str:
        return self.page.evaluate("() => (document.querySelector('.ap2-root, .ap-panel, [class*=agent]')?.innerText || document.body.innerText)")

    def wait_idle(self, timeout=1800, poll=3.0, on_tick=None):
        started = time.time()
        self.page.wait_for_timeout(1500)
        while time.time() - started < timeout:
            if not self.busy():
                return True
            if on_tick:
                on_tick(round(time.time() - started, 1))
            self.page.wait_for_timeout(int(poll * 1000))
        return False

    # ---- 画布节点（真实鼠标 / 键盘） --------------------------------
    def fit_view(self):
        """点「适应画布」，让所有节点都进视口（否则节点在视口外，鼠标点不到）。"""
        btn = self.page.locator("#fitBtn")
        if btn.count():
            btn.first.click()
            self.page.wait_for_timeout(1200)

    def node_box(self, nid: str):
        loc = self.page.locator(f'[data-id="{nid}"]').first
        loc.wait_for(timeout=15000)
        return loc.bounding_box()

    def drag_node(self, nid: str, dx: float, dy: float):
        box = self.node_box(nid)
        x, y = box["x"] + box["width"] / 2, box["y"] + 24
        self.page.mouse.move(x, y)
        self.page.mouse.down()
        self.page.mouse.move(x + dx, y + dy, steps=14)
        self.page.mouse.up()
        self.page.wait_for_timeout(900)

    def set_text_node(self, nid: str, text: str):
        box = self.node_box(nid)
        cx, cy = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
        self.page.mouse.dblclick(cx, cy)
        self.page.wait_for_timeout(700)
        self.page.keyboard.press("Meta+a")
        self.page.keyboard.type(text)
        self.page.keyboard.press("Escape")
        self.page.wait_for_timeout(1200)

    def select_node(self, nid: str):
        box = self.node_box(nid)
        self.page.mouse.click(box["x"] + box["width"] / 2, box["y"] + 24)
        self.page.wait_for_timeout(400)

# ---- 节点生成（真实点击） --------------------------------------
    def set_node_model(self, nid: str, vendor_label: str, model_id: str):
        """选中节点 → 点节点上的模型 chip → 供应商 → 模型（节点面板的两级弹层用文本点）。"""
        model_name = model_id.split("::")[-1]
        self.select_node(nid)
        self.page.wait_for_timeout(500)
        if not self.page.locator(".gp-seg.model").count():
            self.fit_view()
            self.select_node(nid)
            self.page.wait_for_timeout(600)
        self.page.locator(".gp-seg.model").first.click()
        self.page.wait_for_timeout(800)
        self.page.click(f'[data-vendor="{vendor_label}"]')
        self.page.wait_for_timeout(900)
        try:
            self.page.click(f'[data-model="{model_id}"]', timeout=3000)
        except Exception:
            self.page.locator(".model-pop.combo-pop .mi", has_text=model_name).first.click()
        self.page.wait_for_timeout(900)

    def generate_node(self, nid: str):
        """选中节点 → 点节点编辑器右下角的发送/生成按钮（待生成节点这条路径才真的开跑）。"""
        self.select_node(nid)
        self.page.wait_for_timeout(500)
        self.page.locator("button.send").first.click()
        self.page.wait_for_timeout(1500)

    def state_nodes(self):
        return self.page.evaluate("() => (window.__cn.state.doc.nodes||[]).map(n=>({id:n.id,kind:n.kind,x:n.x,y:n.y,text:n.text,model:(n.data&&n.data.gen&&n.data.gen.params&&n.data.gen.params.model)||''}))")


if __name__ == "__main__":
    import sys
    cid = sys.argv[1]
    ui = CanvasUI(cid).start()
    print(json.dumps(ui.state_nodes(), ensure_ascii=False))
    ui.close()