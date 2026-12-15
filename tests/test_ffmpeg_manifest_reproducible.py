"""ffmpeg 清单固定 + 可复现打包 + 安装包清单校验的回归测试。

跑法：python3 -m pytest tests/test_ffmpeg_manifest_reproducible.py -q
或：  python3 -m unittest tests.test_ffmpeg_manifest_reproducible
"""
import gzip
import hashlib
import io
import json
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TOOLS = ROOT / "tools"
for entry in (str(ROOT), str(TOOLS)):
    if entry not in sys.path:
        sys.path.insert(0, entry)

import verify_ffmpeg_manifest as verify_mod  # noqa: E402
from prepare_bundled_python import platform_key  # noqa: E402

PREPARE = TOOLS / "prepare_ffmpeg_manifest.py"
VERIFY = TOOLS / "verify_ffmpeg_manifest.py"
PINNED_DIR = ROOT / "config" / "ffmpeg"


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def read_json(path: Path) -> dict:
    return json.loads(Path(path).read_text(encoding="utf-8"))


class ReproducibleArchiveTests(unittest.TestCase):
    """同一输入打到两个不同 upload 目录，tar.gz 必须逐字节一致。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.backend = self.tmp / "backend"
        self.backend.mkdir()
        (self.backend / "main.py").write_text("# stub\n", encoding="utf-8")
        (self.backend / "NOVAI").write_bytes(b"stub-backend")
        bins = self.tmp / "bins"
        bins.mkdir()
        self.ffmpeg = bins / "ffmpeg"
        self.ffprobe = bins / "ffprobe"
        self.ffmpeg.write_bytes(b"\x7fELF fake ffmpeg 8.1.4")
        self.ffprobe.write_bytes(b"\x7fELF fake ffprobe 8.1.4")
        self.variant = platform_key()

    def run_prepare(self, upload: Path, release_tag: str = None) -> Path:
        args = [
            sys.executable, str(PREPARE),
            "--backend-dir", str(self.backend),
            "--variant", self.variant,
            "--version", "8.1.4",
            "--ffmpeg", str(self.ffmpeg),
            "--ffprobe", str(self.ffprobe),
            "--upload-dir", str(upload),
        ]
        if release_tag:
            args += ["--release-tag", release_tag]
        proc = subprocess.run(args, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        archive = upload / ("ffmpeg-%s.tar.gz" % self.variant)
        self.assertTrue(archive.is_file(), "没有生成 %s" % archive)
        return archive

    def test_same_input_two_uploads_same_sha256(self):
        first = self.run_prepare(self.tmp / "upload-one")
        second = self.run_prepare(self.tmp / "upload-two")
        data_one = first.read_bytes()
        data_two = second.read_bytes()
        self.assertEqual(len(data_one), len(data_two))
        self.assertEqual(sha256_bytes(data_one), sha256_bytes(data_two))
        self.assertEqual(data_one, data_two)
        manifest_one = read_json(first.parent / "ffmpeg-manifest.json")
        manifest_two = read_json(second.parent / "ffmpeg-manifest.json")
        self.assertEqual(manifest_one["asset"]["sha256"], sha256_bytes(data_one))
        self.assertEqual(manifest_two["asset"]["sha256"], sha256_bytes(data_two))
        self.assertEqual(manifest_one["asset"], manifest_two["asset"])
        self.assertEqual(manifest_one["asset"]["size"], len(data_one))
        self.assertEqual(manifest_one["variant"], self.variant)
        self.assertEqual(manifest_one["version"], "8.1.4")
        self.assertNotIn("release_tag", manifest_one)
        installed = read_json(self.backend / "config" / "ffmpeg_manifest.json")
        self.assertEqual(installed["asset"], manifest_one["asset"])

    def test_gzip_header_has_zero_mtime_and_no_filename(self):
        archive = self.run_prepare(self.tmp / "upload-gzip")
        data = archive.read_bytes()
        self.assertEqual(data[:2], b"\x1f\x8b")
        self.assertEqual(data[4:8], b"\x00\x00\x00\x00")
        self.assertEqual(data[3] & 0x08, 0, "gzip 头不应写 FNAME（会带临时目录/文件名）")

    def test_tar_members_have_fixed_metadata(self):
        archive = self.run_prepare(self.tmp / "upload-tar")
        data = archive.read_bytes()
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
            members = tar.getmembers()
        self.assertEqual([m.name for m in members], ["ffmpeg", "ffprobe"])
        for member in members:
            self.assertTrue(member.isfile(), member.name)
            self.assertEqual(member.mtime, 0, member.name + " mtime")
            self.assertEqual(member.uid, 0, member.name + " uid")
            self.assertEqual(member.gid, 0, member.name + " gid")
            self.assertEqual(member.uname, "", member.name + " uname")
            self.assertEqual(member.gname, "", member.name + " gname")
            self.assertEqual(member.mode, 0o755, member.name + " mode")
            self.assertEqual(member.pax_headers, {}, member.name + " pax_headers")
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
            self.assertEqual(tar.extractfile("ffmpeg").read(), self.ffmpeg.read_bytes())
            self.assertEqual(tar.extractfile("ffprobe").read(), self.ffprobe.read_bytes())

    def test_release_tag_is_written_when_given(self):
        archive = self.run_prepare(self.tmp / "upload-tag", release_tag="ffmpeg-lgpl-v1")
        for manifest_path in (archive.parent / "ffmpeg-manifest.json",
                              self.backend / "config" / "ffmpeg_manifest.json"):
            manifest = read_json(manifest_path)
            self.assertEqual(manifest["release_tag"], "ffmpeg-lgpl-v1")
            self.assertEqual(manifest["variant"], self.variant)
            self.assertEqual(manifest["asset"]["sha256"], sha256_bytes(archive.read_bytes()))


class VerifyManifestTests(unittest.TestCase):
    """安装包清单 vs 仓库固定清单：字段必须逐项一致。"""

    SHA = "081d28c853bd9938d915f2c525405204d725cf986837e3274bb8bd2557bae6d2"

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.pinned = PINNED_DIR / "ffmpeg-manifest-darwin-arm64.json"
        self.installed = self.tmp / "ffmpeg_manifest.json"
        shutil.copyfile(self.pinned, self.installed)

    def write_manifest(self, data: dict) -> Path:
        path = self.tmp / "mutated.json"
        path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return path

    def run_cli(self, manifest: Path, variant: str):
        return subprocess.run(
            [sys.executable, str(VERIFY), "--manifest", str(manifest), "--variant", variant],
            capture_output=True, text=True)

    def test_verify_returns_manifest_when_identical(self):
        manifest = verify_mod.verify(self.installed, "darwin-arm64")
        self.assertEqual(manifest["asset"]["sha256"], self.SHA)
        self.assertEqual(manifest["release_tag"], "ffmpeg-lgpl-v1")

    def test_cli_prints_ok_with_variant_and_sha256(self):
        proc = self.run_cli(self.installed, "darwin-arm64")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        ok_lines = [line for line in proc.stdout.splitlines() if "OK" in line]
        self.assertEqual(len(ok_lines), 1, proc.stdout)
        self.assertIn("darwin-arm64", ok_lines[0])
        self.assertIn(self.SHA, ok_lines[0])

    def test_mismatched_fields_are_reported_by_name(self):
        cases = [
            ("asset.sha256", lambda m: m["asset"].__setitem__("sha256", "0" * 64)),
            ("asset.filename", lambda m: m["asset"].__setitem__("filename", "other.tar.gz")),
            ("asset.size", lambda m: m["asset"].__setitem__("size", m["asset"]["size"] + 1)),
            ("version", lambda m: m.__setitem__("version", "8.1.5")),
            ("license", lambda m: m.__setitem__("license", "GPL")),
            ("variant", lambda m: m.__setitem__("variant", "darwin-x64")),
            ("release_tag", lambda m: m.__setitem__("release_tag", "ffmpeg-lgpl-v2")),
            ("binaries", lambda m: m.__setitem__("binaries", ["ffmpeg"])),
        ]
        for field, mutate in cases:
            with self.subTest(field=field):
                data = read_json(self.pinned)
                mutate(data)
                mutated = self.write_manifest(data)
                with self.assertRaises(ValueError) as ctx:
                    verify_mod.verify(mutated, "darwin-arm64")
                self.assertIn(field, str(ctx.exception))

    def test_cli_fails_when_sha256_changed(self):
        data = read_json(self.pinned)
        data["asset"]["sha256"] = "0" * 64
        proc = self.run_cli(self.write_manifest(data), "darwin-arm64")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("asset.sha256", proc.stderr)
        self.assertNotIn("OK", proc.stdout)

    def test_missing_pinned_manifest_says_unsupported(self):
        with self.assertRaises(ValueError) as ctx:
            verify_mod.verify(self.installed, "darwin-x64")
        self.assertIn("该平台不支持自动下载 ffmpeg", str(ctx.exception))
        proc = self.run_cli(self.installed, "darwin-x64")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("该平台不支持自动下载 ffmpeg", proc.stderr)
        self.assertIn("darwin-x64", proc.stderr)
        self.assertIn("ffmpeg-manifest-darwin-x64.json", proc.stderr)

    def test_missing_pinned_manifest_wins_even_if_installed_absent(self):
        proc = self.run_cli(self.tmp / "does-not-exist.json", "darwin-x64")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("该平台不支持自动下载 ffmpeg", proc.stderr)

    def test_missing_installed_manifest_is_reported(self):
        with self.assertRaises(ValueError) as ctx:
            verify_mod.verify(self.tmp / "does-not-exist.json", "darwin-arm64")
        self.assertIn("找不到清单", str(ctx.exception))


class PinnedManifestContentTests(unittest.TestCase):
    """仓库固定的 v1 清单必须与 Release ffmpeg-lgpl-v1 的真实资产一致。"""

    EXPECTED = {
        "darwin-arm64": {
            "sha256": "081d28c853bd9938d915f2c525405204d725cf986837e3274bb8bd2557bae6d2",
            "size": 21072477,
            "filename": "ffmpeg-darwin-arm64.tar.gz",
        },
        "linux-x64": {
            "sha256": "b96819d9014eebe6197411b2507c6e5855bb297741acef82a4b4ea4414aa5e5b",
            "size": 29473692,
            "filename": "ffmpeg-linux-x64.tar.gz",
        },
    }

    def test_pinned_manifests(self):
        for variant, expected in self.EXPECTED.items():
            with self.subTest(variant=variant):
                manifest = read_json(PINNED_DIR / ("ffmpeg-manifest-%s.json" % variant))
                self.assertEqual(manifest["variant"], variant)
                self.assertEqual(manifest["platform"], variant)
                self.assertEqual(manifest["version"], "8.1.4")
                self.assertEqual(manifest["license"], "LGPL")
                self.assertEqual(manifest["release_tag"], "ffmpeg-lgpl-v1")
                self.assertEqual(manifest["asset"]["filename"], expected["filename"])
                self.assertEqual(manifest["asset"]["sha256"], expected["sha256"])
                self.assertEqual(manifest["asset"]["size"], expected["size"])
                self.assertEqual(manifest["asset"]["archive"], "tar.gz")
                self.assertEqual(manifest["binaries"], ["ffmpeg", "ffprobe"])


if __name__ == "__main__":
    unittest.main()
