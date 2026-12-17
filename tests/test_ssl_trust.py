# -*- coding: utf-8 -*-
"""server.ssl_trust：启动时把标准库默认 HTTPS 信任库指到随包 certifi CA。"""

import os
import subprocess
import sys
import unittest
import unittest.mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server import ssl_trust

ROOT = Path(__file__).resolve().parents[1]


class SslTrustBootstrapTests(unittest.TestCase):
    def test_sets_ssl_cert_file_to_certifi_bundle(self):
        import certifi

        with unittest.mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("SSL_CERT_FILE", None)
            self.assertTrue(ssl_trust.bootstrap())
            self.assertEqual(os.environ.get("SSL_CERT_FILE"), certifi.where())

    def test_does_not_override_explicit_ssl_cert_file(self):
        with unittest.mock.patch.dict(os.environ, {"SSL_CERT_FILE": "/tmp/custom-ca.pem"}):
            self.assertFalse(ssl_trust.bootstrap())
            self.assertEqual(os.environ.get("SSL_CERT_FILE"), "/tmp/custom-ca.pem")

    @unittest.skipIf(sys.platform == "win32", "Windows 默认上下文读系统证书库")
    def test_bootstrap_restores_ca_loading_for_default_ssl_context(self):
        code = "\n".join([
            "import os, ssl",
            "before = len(ssl.create_default_context().get_ca_certs())",
            "os.environ.pop('SSL_CERT_FILE', None)",  # 用户没设，bootstrap 才会接管
            "from server import ssl_trust",
            "changed = ssl_trust.bootstrap()",
            "after = len(ssl.create_default_context().get_ca_certs())",
            "print(before, int(changed), after)",
        ])
        env = os.environ.copy()
        # 模拟安装版里 OpenSSL 编译默认证书路径不存在的状态
        env["SSL_CERT_FILE"] = "/tmp/novai-no-such-ca-file.pem"
        env["SSL_CERT_DIR"] = "/tmp/novai-no-such-ca-dir"
        result = subprocess.run([sys.executable, "-c", code], cwd=str(ROOT), env=env,
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        before, changed, after = map(int, result.stdout.strip().split())
        self.assertEqual(before, 0)
        self.assertEqual(changed, 1)
        self.assertGreater(after, 0)

    def test_main_bootstraps_ssl_trust_before_any_ssl_context(self):
        source = (ROOT / "main.py").read_text(encoding="utf-8")
        boot = source.index("_bootstrap_ssl_trust()")
        self.assertLess(boot, source.index('"--mcp" in sys.argv'))
        self.assertLess(boot, source.index("_INSECURE_SSL_CONTEXT = ssl.create_default_context()"))


if __name__ == "__main__":
    unittest.main()
