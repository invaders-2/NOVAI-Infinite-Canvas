#!/usr/bin/env python3
import sys
sys.path.insert(0, "tools/real_task")
from ui_runner import CanvasUI
cid, name = sys.argv[1], sys.argv[2]
ui = CanvasUI(cid).start()
ui.page.reload(wait_until="domcontentloaded")
ui.page.wait_for_timeout(3500)
ui.open_agent()
ui.page.wait_for_timeout(2500)
ui.shot(name)
print(ui.panel_text()[:300].replace("\n", " | "))
ui.close()
