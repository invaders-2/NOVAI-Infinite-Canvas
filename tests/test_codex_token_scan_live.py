# -*- coding: utf-8 -*-
"""真机复验（慢）：真 codex 0.139 + 本地 mock 上游，跑一轮文本 + shell，扫描令牌 0 命中。

入口是 tools/security/codex_token_scan.py::run_scan（独立 NOVAI_DATA_DIR + 随机端口 +
本地 mock 上游，不读正式数据、不花积分）。找不到 codex 二进制时 skip。
"""
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.security import codex_token_scan as scan  # noqa: E402


@pytest.mark.live
@pytest.mark.timeout(300)
def test_codex_run_token_live_scan():
    binary = scan.find_codex_binary()
    if not binary:
        pytest.skip("找不到 codex 二进制（NOVAI_CODEX_BIN / PATH）")
    result = scan.run_scan(codex_bin=binary, keep_work=False, timeout=240.0)
    payload = json.dumps(result, ensure_ascii=False)
    assert result.get("ok") is True, payload[:4000]
    assert result["run"]["done_status"] == "ok", payload[:4000]
    assert result["run"]["shell_ran"] is True, "这轮没有真的执行 shell 命令"
    assert result["scan"]["local_hits"] == [], payload[:4000]
    assert result["scan"]["run_hits"] == [], payload[:4000]
    assert result["scan"]["pattern_hits"] == [], payload[:4000]
    assert result["http"]["after_end_responses_status"] == 401
    assert result["http"]["after_end_chat_status"] == 401
    assert result["http"]["after_end_beat_tools_status"] == 401
