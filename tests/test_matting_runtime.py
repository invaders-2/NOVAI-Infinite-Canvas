# -*- coding: utf-8 -*-
"""本地抠图运行时选择：执行器（CoreML/CPU）、线程数、模型文件、CoreML 卡死兜底。

2026-12-09 换模型：RMBG-2.0（CC BY-NC 4.0，非商用）从默认下载里拿掉，改 BiRefNet（MIT，
1024 输入，约 928MB，公开 ONNX 导出）。原来「CoreML 只认 fp16 变体」的分支随之删除——
BiRefNet 只有一份 fp32 ONNX：默认纯 CPU；显式 NOVAI_MATTING_PROVIDER=coreml 才走 CoreML，
卡死由超时兜底永久回落 CPU。
不加载真模型、不跑真推理。
"""
import sys
import types
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main

MODEL_NAME = "birefnet_1024.onnx"


@pytest.fixture
def models_dir(tmp_path, monkeypatch):
    """把模型目录指到临时目录，并把期望大小压到几 KB。"""
    monkeypatch.setattr(main, "_MODELS_DIR", str(tmp_path))
    monkeypatch.setattr(main, "BASE_DIR", str(tmp_path))
    # 期望大小要显著大于 1024：判定逻辑是「大小 >= 期望-1024」，太小就测不出截断
    monkeypatch.setattr(main, "_MATTING_MODEL_SIZE", 4096)
    monkeypatch.setattr(main, "_MATTING_SESSION", None)
    monkeypatch.setattr(main, "_MATTING_COREML_DISABLED", {"flag": False})
    monkeypatch.setitem(main._MATTING_ACTIVE, "provider", "")
    monkeypatch.delenv("NOVAI_MATTING_PROVIDER", raising=False)
    monkeypatch.delenv("NOVAI_MATTING_THREADS", raising=False)
    return tmp_path


def make_model(root, name, size):
    path = root / name
    path.write_bytes(b"x" * size)
    return str(path)


class TestProviderChoice:
    def test_darwin_defaults_to_cpu(self, monkeypatch):
        # 2026-12 实测 macOS 26 + ORT 1.22 + BiRefNet fp32：CoreML 301s 无输出，默认改 CPU
        monkeypatch.setattr(main.sys, "platform", "darwin")
        monkeypatch.delenv("NOVAI_MATTING_PROVIDER", raising=False)
        assert main._matting_prefer_coreml() is False
        assert main._matting_provider_choice() == "cpu"

    def test_env_coreml_enables_explicitly(self, monkeypatch):
        monkeypatch.setattr(main.sys, "platform", "darwin")
        monkeypatch.setenv("NOVAI_MATTING_PROVIDER", "coreml")
        assert main._matting_prefer_coreml() is True
        assert main._matting_provider_choice() == "coreml"

    def test_windows_defaults_to_cpu(self, monkeypatch):
        monkeypatch.setattr(main.sys, "platform", "win32")
        assert main._matting_prefer_coreml() is False
        assert main._matting_provider_choice() == "cpu"

    def test_env_forces_cpu(self, monkeypatch):
        monkeypatch.setattr(main.sys, "platform", "darwin")
        monkeypatch.setenv("NOVAI_MATTING_PROVIDER", "cpu")
        assert main._matting_prefer_coreml() is False

    def test_env_unknown_value_keeps_default(self, monkeypatch):
        monkeypatch.setattr(main.sys, "platform", "darwin")
        monkeypatch.setenv("NOVAI_MATTING_PROVIDER", "gpu")
        assert main._matting_prefer_coreml() is False


class TestThreadCount:
    def test_default_is_auto(self, models_dir):
        # 实测默认（按物理核数）比手写 4 线程快：36.7s vs 55.2s
        assert main._matting_thread_count() == 0

    @pytest.mark.parametrize("raw,expected", [("1", 1), ("2", 2), ("8", 8), ("0", 0)])
    def test_env_parsed(self, models_dir, monkeypatch, raw, expected):
        monkeypatch.setenv("NOVAI_MATTING_THREADS", raw)
        assert main._matting_thread_count() == expected

    @pytest.mark.parametrize("raw", ["abc", "", "-1", "999"])
    def test_bad_env_falls_back_to_auto(self, models_dir, monkeypatch, raw):
        monkeypatch.setenv("NOVAI_MATTING_THREADS", raw)
        assert main._matting_thread_count() == 0


class TestModelVariant:
    def test_single_variant_is_birefnet(self, models_dir, monkeypatch):
        monkeypatch.setattr(main.sys, "platform", "darwin")
        make_model(models_dir, MODEL_NAME, 4096)
        assert [name for name, _ in main._matting_model_paths()] == ["birefnet"]
        assert main._matting_model_downloaded() is True

    def test_truncated_file_is_not_downloaded(self, models_dir):
        make_model(models_dir, MODEL_NAME, 512)   # 半截 .part 改名过来的损坏文件
        assert main._matting_model_paths() == []
        assert main._matting_model_downloaded() is False

    def test_legacy_rmbg_file_is_ignored(self, models_dir, monkeypatch):
        # 老版本留下的 RMBG（CC BY-NC）不再参与：只有它时视为模型未下载
        monkeypatch.setattr(main.sys, "platform", "darwin")
        make_model(models_dir, "rmbg_2.0.onnx", 4096)
        make_model(models_dir, "rmbg_2.0_fp16.onnx", 4096)
        assert main._matting_model_paths() == []
        assert main._matting_model_downloaded() is False

    def test_download_spec_restored_with_local_matting(self, models_dir, monkeypatch):
        # 2026-12-13 本地抠图恢复：下载入口与 spec 一起回来，模型仍是同一个 BiRefNet
        assert hasattr(main, "_download_matting_model")
        spec = main._matting_download_spec()
        assert spec["variant"] == "birefnet"
        assert spec["path"].endswith(MODEL_NAME)

    def test_cleanup_removes_legacy_rmbg_files(self, models_dir, monkeypatch):
        legacy = [make_model(models_dir, name, 4096) for name in main._LEGACY_MATTING_MODEL_NAMES]
        keep = make_model(models_dir, MODEL_NAME, 4096)
        main._cleanup_old_matting_model()
        for path in legacy:
            assert not Path(path).exists()
        assert Path(keep).exists()


def fake_ort(calls, coreml_available=True, fail_coreml=False):
    module = types.SimpleNamespace()

    class FakeSession:
        def __init__(self, path, sess_options=None, providers=None):
            calls.append({"path": path, "providers": providers,
                          "threads": getattr(sess_options, "intra_op_num_threads", None)})
            if fail_coreml and any("CoreML" in str(p) for p in (providers or [])):
                raise RuntimeError("CoreML EP unavailable")
            self._providers = [p[0] if isinstance(p, tuple) else p for p in (providers or [])]

        def get_providers(self):
            return self._providers

    module.InferenceSession = FakeSession
    module.get_available_providers = lambda: (["CoreMLExecutionProvider", "CPUExecutionProvider"]
                                              if coreml_available else ["CPUExecutionProvider"])
    module.SessionOptions = lambda: types.SimpleNamespace(intra_op_num_threads=0)
    return module


class TestPlan:
    def test_coreml_plan_when_provider_available(self, models_dir, monkeypatch):
        monkeypatch.setattr(main.sys, "platform", "darwin")
        monkeypatch.setenv("NOVAI_MATTING_PROVIDER", "coreml")
        make_model(models_dir, MODEL_NAME, 4096)
        plan = main._matting_plan(fake_ort([]))
        assert plan["provider"] == "coreml" and plan["model"] == "birefnet"
        assert plan["providers"][0][0] == "CoreMLExecutionProvider"
        assert plan["providers"][0][1]["ModelFormat"] == "MLProgram"
        assert plan["providers"][-1] == "CPUExecutionProvider"      # 兜底必须留着

    def test_coreml_disabled_flag_forces_cpu(self, models_dir, monkeypatch):
        monkeypatch.setattr(main.sys, "platform", "darwin")
        monkeypatch.setenv("NOVAI_MATTING_PROVIDER", "coreml")
        make_model(models_dir, MODEL_NAME, 4096)
        monkeypatch.setattr(main, "_MATTING_COREML_DISABLED", {"flag": True})
        plan = main._matting_plan(fake_ort([]))
        assert plan["provider"] == "cpu"
        assert plan["providers"] == ["CPUExecutionProvider"]

    def test_no_coreml_provider_available_falls_to_cpu(self, models_dir, monkeypatch):
        monkeypatch.setattr(main.sys, "platform", "darwin")
        monkeypatch.setenv("NOVAI_MATTING_PROVIDER", "coreml")
        make_model(models_dir, MODEL_NAME, 4096)
        plan = main._matting_plan(fake_ort([], coreml_available=False))
        assert plan["provider"] == "cpu"

    def test_darwin_default_plan_is_cpu(self, models_dir, monkeypatch):
        monkeypatch.setattr(main.sys, "platform", "darwin")
        make_model(models_dir, MODEL_NAME, 4096)
        plan = main._matting_plan(fake_ort([]))
        assert plan["provider"] == "cpu"
        assert plan["providers"] == ["CPUExecutionProvider"]

    def test_no_model_returns_none(self, models_dir):
        assert main._matting_plan(fake_ort([])) is None


class TestSessionBuild:
    def test_coreml_session_and_active_record(self, models_dir, monkeypatch):
        monkeypatch.setattr(main.sys, "platform", "darwin")
        monkeypatch.setenv("NOVAI_MATTING_PROVIDER", "coreml")
        make_model(models_dir, MODEL_NAME, 4096)
        calls = []
        monkeypatch.setitem(sys.modules, "onnxruntime", fake_ort(calls))
        sess = main._matting_session()
        assert sess is not None
        assert calls[0]["path"].endswith(MODEL_NAME)
        assert calls[0]["providers"][0][0] == "CoreMLExecutionProvider"
        assert main._MATTING_ACTIVE["provider"] == "coreml"
        assert main._MATTING_ACTIVE["model"] == MODEL_NAME

    def test_coreml_creation_failure_falls_back_to_cpu(self, models_dir, monkeypatch):
        monkeypatch.setattr(main.sys, "platform", "darwin")
        monkeypatch.setenv("NOVAI_MATTING_PROVIDER", "coreml")
        make_model(models_dir, MODEL_NAME, 4096)
        calls = []
        module = fake_ort(calls, fail_coreml=True)
        plan = main._matting_plan(module)
        sess, used = main._create_matting_session(module, plan)
        assert used == "cpu"
        assert calls[-1]["providers"] == ["CPUExecutionProvider"]
        assert main._MATTING_COREML_DISABLED["flag"] is True

    def test_session_is_singleton_under_lock(self, models_dir, monkeypatch):
        monkeypatch.setattr(main.sys, "platform", "win32")
        make_model(models_dir, MODEL_NAME, 4096)
        calls = []
        monkeypatch.setitem(sys.modules, "onnxruntime", fake_ort(calls))
        first = main._matting_session()
        second = main._matting_session()
        assert first is second
        assert len(calls) == 1

    def test_no_model_returns_none(self, models_dir, monkeypatch):
        assert main._matting_session() is None


class TestRunWithTimeout:
    def test_returns_value(self):
        value, error = main._run_with_timeout(lambda: 42, 5)
        assert value == 42 and error is None

    def test_timeout_returns_error(self):
        value, error = main._run_with_timeout(lambda: time.sleep(0.5), 0.05)
        assert value is None and isinstance(error, TimeoutError)

    def test_exception_is_passed_back(self):
        def boom():
            raise ValueError("nope")
        value, error = main._run_with_timeout(boom, 5)
        assert value is None and isinstance(error, ValueError)


class TestOutputMask:
    def test_sigmoid_applied_for_logits(self):
        import numpy as np
        logits = np.array([[[[-2.0, 0.0, 2.0]]]], np.float32)
        mask = main._matting_mask_from_output(logits)
        assert mask.shape == (1, 3)
        assert mask[0, 0] < 0.2 and abs(float(mask[0, 1]) - 0.5) < 1e-6 and mask[0, 2] > 0.8

    def test_probability_output_is_kept(self):
        import numpy as np
        probs = np.array([[[[0.1, 0.5, 0.9]]]], np.float32)
        mask = main._matting_mask_from_output(probs)
        assert mask.shape == (1, 3)
        assert abs(float(mask[0, 1]) - 0.5) < 1e-6


class TestInferFallback:
    def test_coreml_hang_retries_on_cpu_and_disables_coreml(self, models_dir, monkeypatch):
        class FakeSess:
            def __init__(self, out):
                self._out = out

            def get_inputs(self):
                return [types.SimpleNamespace(name="pixel_values")]

            def run(self, _none, feed):
                return [self._out]

        import numpy as np
        coreml_sess = FakeSess(np.zeros((1, 1, 4, 4), np.float32))
        cpu_sess = FakeSess(np.ones((1, 1, 4, 4), np.float32))
        monkeypatch.setitem(main._MATTING_ACTIVE, "provider", "coreml")
        monkeypatch.setattr(main, "_run_with_timeout", lambda fn, t: (None, TimeoutError("卡死")))
        monkeypatch.setattr(main, "_matting_session", lambda: cpu_sess)
        out = main._matting_infer(coreml_sess, np.zeros((1, 3, 4, 4), np.float32))
        assert float(out[0, 0, 0, 0]) == 1.0          # 用的是 CPU 结果
        assert main._MATTING_COREML_DISABLED["flag"] is True


class TestConcurrency:
    def test_at_most_three_concurrent_inference(self, models_dir, monkeypatch):
        # 3 张并发是产品上限：再多内存/调度都吃亏，用信号量卡住
        import threading
        import numpy as np
        state = {"now": 0, "max": 0}
        lock = threading.Lock()

        class FakeSess:
            def get_inputs(self):
                return [types.SimpleNamespace(name="pixel_values")]

            def run(self, _none, feed):
                with lock:
                    state["now"] += 1
                    state["max"] = max(state["max"], state["now"])
                time.sleep(0.08)
                with lock:
                    state["now"] -= 1
                return [np.zeros((1, 1, 2, 2), np.float32)]

        monkeypatch.setitem(main._MATTING_ACTIVE, "provider", "cpu")
        workers = [threading.Thread(target=lambda: main._matting_infer(FakeSess(), np.zeros((1, 3, 2, 2), np.float32)))
                   for _ in range(6)]
        for w in workers:
            w.start()
        for w in workers:
            w.join()
        assert 1 <= state["max"] <= main._MATTING_CONCURRENCY


class TestPreflight:
    def test_missing_model_message(self, models_dir):
        assert main._matting_preflight_error() == main._MATTING_MODEL_MISSING_DETAIL

    def test_missing_runtime_message(self, models_dir, monkeypatch):
        make_model(models_dir, MODEL_NAME, 4096)
        monkeypatch.setattr(main, "_matting_runtime_ready", lambda: False)
        assert main._matting_preflight_error() == main._MATTING_COMPONENTS_MISSING_DETAIL

    def test_ready_when_model_and_runtime_present(self, models_dir, monkeypatch):
        make_model(models_dir, MODEL_NAME, 4096)
        monkeypatch.setattr(main, "_matting_runtime_ready", lambda: True)
        assert main._matting_preflight_error() == ""
