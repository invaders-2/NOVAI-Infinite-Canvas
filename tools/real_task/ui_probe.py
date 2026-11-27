#!/usr/bin/env python3
"""无头打开画布 UI，列出关键可交互元素（给 playwright 驱动选选择器用）。"""
import json
import sys
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:3942"
canvas_id = sys.argv[1]
shot = sys.argv[2] if len(sys.argv) > 2 else "/tmp/uiprobe.png"

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1600, "height": 1000})
    logs = []
    page.on("console", lambda m: logs.append(f"{m.type}: {m.text}"[:300]))
    page.on("pageerror", lambda e: logs.append(f"pageerror: {e}"[:300]))
    page.goto(f"{BASE}/static/canvas.html?canvas={canvas_id}", wait_until="domcontentloaded", timeout=60000)
    page.wait_for_timeout(6000)
    page.screenshot(path=shot)
    info = page.evaluate("""() => {
      const q = (sel) => Array.from(document.querySelectorAll(sel)).slice(0, 8).map(el => ({
        tag: el.tagName.toLowerCase(), id: el.id, cls: (el.className||'').toString().slice(0,80),
        text: (el.innerText||'').trim().slice(0,60), ph: el.getAttribute('placeholder')||''}));
      return {
        title: document.title,
        rootChildren: document.getElementById('root')?.children.length,
        textareas: q('textarea'),
        inputs: q('input'),
        buttons: q('button'),
        canvases: q('canvas'),
        agentNodes: Array.from(document.querySelectorAll('[data-node-id],[data-id]')).slice(0,10).map(el => el.getAttribute('data-node-id')||el.getAttribute('data-id')),
        bodyText: (document.body.innerText||'').slice(0, 600)
      };
    }""")
    print(json.dumps(info, ensure_ascii=False, indent=1))
    print("LOGS:", json.dumps(logs[-15:], ensure_ascii=False, indent=1))
    browser.close()
