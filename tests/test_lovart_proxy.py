import asyncio
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main
from server import net_proxy

DETECTED = "http://127.0.0.1:7897"
DISABLED_MOUNTS = {"all://": None, "http://": None, "https://": None}


def _client_mounts(provider):
    async def build():
        client = main.lovart_http_client(provider, 5)
        try:
            return client.trust_env, {getattr(k, "pattern", k): v for k, v in client._mounts.items()}
        finally:
            await client.aclose()
    return asyncio.run(build())


class LovartProxyTests(unittest.TestCase):
    """Lovart 网关必须默认走系统代理，不能跟随全局 NOVAI_USE_PROXY（默认 False 会直连失败）。"""

    def test_auto_uses_detected_proxy(self):
        with patch.object(net_proxy, "detect_system_proxy", return_value=DETECTED):
            trust_env, mounts = _client_mounts({"use_proxy": "auto"})
        self.assertFalse(trust_env)
        self.assertIn("all://", mounts)
        self.assertIsNotNone(mounts["all://"])

    def test_on_uses_detected_proxy(self):
        with patch.object(net_proxy, "detect_system_proxy", return_value=DETECTED):
            trust_env, mounts = _client_mounts({"use_proxy": "on"})
        self.assertFalse(trust_env)
        self.assertIsNotNone(mounts["all://"])

    def test_off_bypasses_proxy(self):
        with patch.object(net_proxy, "detect_system_proxy", return_value=DETECTED) as detect:
            trust_env, mounts = _client_mounts({"use_proxy": "off"})
        self.assertFalse(trust_env)
        self.assertEqual(mounts, DISABLED_MOUNTS)
        detect.assert_not_called()

    def test_missing_field_falls_back_to_auto(self):
        for provider in ({"id": "lovart"}, {"use_proxy": None}, None):
            with self.subTest(provider=provider):
                with patch.object(net_proxy, "detect_system_proxy", return_value=DETECTED):
                    trust_env, mounts = _client_mounts(provider)
                self.assertFalse(trust_env)
                self.assertIsNotNone(mounts["all://"])

    def test_global_proxy_off_does_not_disable_lovart_auto(self):
        # 防回归关键：NOVAI_USE_PROXY=0 时 _TRUST_ENV 为 False，auto 仍必须走代理
        with patch.object(main, "_TRUST_ENV", False), \
                patch.object(net_proxy, "detect_system_proxy", return_value=DETECTED):
            for provider in ({"use_proxy": "auto"}, None):
                with self.subTest(provider=provider):
                    trust_env, mounts = _client_mounts(provider)
                    self.assertFalse(trust_env)
                    self.assertIsNotNone(mounts["all://"])


if __name__ == "__main__":
    unittest.main()
