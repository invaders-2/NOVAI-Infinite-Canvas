# -*- coding: utf-8 -*-
"""运行级模型令牌（server/super_assistant/run_tokens.py）：签发 / 解析 / 作废 / 隔离。"""
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.super_assistant import run_tokens  # noqa: E402


@pytest.fixture(autouse=True)
def _clean_tokens():
    run_tokens.reset_for_tests()
    try:
        yield
    finally:
        run_tokens.reset_for_tests()


def test_issue_and_resolve():
    token = run_tokens.issue("run_a")
    assert token.startswith("nrt_")
    assert token == run_tokens.token_for_run("run_a")
    assert run_tokens.resolve(token) == "run_a"
    assert run_tokens.count() == 1


def test_revoke_run_makes_token_invalid():
    token = run_tokens.issue("run_a")
    assert run_tokens.revoke_run("run_a") is True
    assert run_tokens.resolve(token) == ""
    assert run_tokens.revoke_run("run_a") is False, "重复作废是幂等的"


def test_revoke_token_only_removes_that_token():
    first = run_tokens.issue("run_a")
    second = run_tokens.issue("run_b")
    assert run_tokens.revoke_token(first) is True
    assert run_tokens.resolve(first) == ""
    assert run_tokens.resolve(second) == "run_b"
    assert run_tokens.revoke_token(first) is False


def test_two_runs_get_different_tokens_and_do_not_cross():
    token_a = run_tokens.issue("run_a")
    token_b = run_tokens.issue("run_b")
    assert token_a != token_b
    assert run_tokens.resolve(token_a) == "run_a"
    assert run_tokens.resolve(token_b) == "run_b"
    assert run_tokens.resolve(token_a) != "run_b"


def test_reissue_same_run_invalidates_the_old_token():
    old = run_tokens.issue("run_a")
    new = run_tokens.issue("run_a")
    assert new != old
    assert run_tokens.resolve(old) == "", "同一运行重复签发时旧令牌必须立即失效"
    assert run_tokens.resolve(new) == "run_a"
    assert run_tokens.count() == 1


def test_malformed_tokens_are_rejected():
    token = run_tokens.issue("run_a")
    for bad in (None, "", "   ", "not-a-token", "nrt_", "nrt_short", "NRT_" + "x" * 40,
                token + "x", token[:-1]):
        assert run_tokens.resolve(bad) == "", bad


def test_empty_run_id_is_rejected():
    with pytest.raises(ValueError):
        run_tokens.issue("")
    assert run_tokens.count() == 0


def test_looks_like_run_token_is_format_only():
    token = run_tokens.issue("run_a")
    assert run_tokens.looks_like_run_token(token) is True
    run_tokens.revoke_run("run_a")
    # 已作废的令牌格式仍然「像运行令牌」：旧接口据此直接 401，而不是当成模型密钥
    assert run_tokens.looks_like_run_token(token) is True
    assert run_tokens.looks_like_run_token("Bearer nrt_x") is False


def test_model_whitelist_covers_spec_and_compact_models():
    run_tokens.issue("run_a", ["provider/spec-model", "provider/compact-model"])
    assert run_tokens.model_allowed("run_a", "provider/spec-model") is True
    assert run_tokens.model_allowed("run_a", "spec-model") is True
    assert run_tokens.model_allowed("run_a", "provider::spec-model") is True
    assert run_tokens.model_allowed("run_a", "provider/compact-model") is True
    assert run_tokens.model_allowed("run_a", "provider/other-model") is False
    assert run_tokens.allowed_models("run_a") == ["provider/spec-model",
                                                  "provider/compact-model"]


def test_revoke_clears_model_whitelist():
    token = run_tokens.issue("run_a", ["provider/spec-model"])
    assert run_tokens.allowed_models("run_a")
    assert run_tokens.revoke_run("run_a") is True
    assert run_tokens.allowed_models("run_a") == []
    assert run_tokens.resolve(token) == ""


def test_issue_without_models_keeps_old_unrestricted_behavior():
    run_tokens.issue("run_a")
    assert run_tokens.allowed_models("run_a") == []
    assert run_tokens.model_allowed("run_a", "anything/at-all") is True


def test_tokens_are_per_process_memory_only():
    """模块不提供落盘 / 读取入口：重启即失效靠「只存在这个字典里」保证。"""
    token = run_tokens.issue("run_a")
    assert run_tokens.active_run_ids() == ["run_a"]
    run_tokens.reset_for_tests()
    assert run_tokens.resolve(token) == ""
