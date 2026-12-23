#!/usr/bin/env python3
"""Shotpad 一键构建脚本 — PyInstaller 打包 + NSIS 安装包"""

import os
import sys
import shutil
import fnmatch
import subprocess
import platform

ROOT = os.path.dirname(os.path.abspath(__file__))
DIST_DESKTOP = os.path.join(ROOT, "dist-desktop")
APP_NAME = "Shotpad"

# 随包 Codex：这条流水线只产出 Windows x64 包（PyInstaller + NSIS），所以固定 win32-x64。
# 目录名 / 清单名 / 二进制名都不在这里写死，全部来自 server/agent_engine/codex-bundle-spec.json。
CODEX_PLATFORM = "win32-x64"
PREPARE_CODEX = os.path.join(ROOT, "desktop", "scripts", "prepare-codex.js")
VERIFY_CODEX_BUNDLE = os.path.join(ROOT, "desktop", "scripts", "verify-codex-bundle.js")


def run(cmd, cwd=None, shell=True):
    cwd = cwd or ROOT
    print(f"  $ {cmd}")
    subprocess.run(cmd, shell=shell, cwd=cwd, check=True)


def node_bin():
    """打包必须用 Node 跑 prepare-codex.js（取 npm 上的 Codex 平台包并校验 sha256）。"""
    for name in ("node", "node.exe"):
        found = shutil.which(name)
        if found:
            return found
    print("❌ 找不到 node：随包 Codex 由 desktop/scripts/prepare-codex.js 准备，需要 Node.js（含 npm）")
    sys.exit(1)


def stage_codex():
    """取本平台那一份引擎并按安装布局落到 dist-desktop/novai-agent/。

    installer.nsi 直接 File 进 $INSTDIR/novai-agent；launcher.py 起后端前从这里注入
    NOVAI_CODEX_BUNDLED。任何一步失败（缺件 / 哈希不符 / 串平台）都必须让构建失败，
    不许装出一个跑不起来的包。
    """
    print("=== 准备随包 Codex ===")
    node = node_bin()
    run(f'"{node}" "{PREPARE_CODEX}" --platform {CODEX_PLATFORM} --stage "{DIST_DESKTOP}"')
    run(f'"{node}" "{VERIFY_CODEX_BUNDLE}" --platform {CODEX_PLATFORM} --resources "{DIST_DESKTOP}"')
    print(f"✅ 随包 Codex → {os.path.join(DIST_DESKTOP, 'novai-agent')}")


def clean():
    """清理旧的构建产物"""
    print("=== 清理旧产物 ===")
    for d in ["build", "dist", "dist-desktop", "__pycache__"]:
        p = os.path.join(ROOT, d)
        if os.path.isdir(p):
            shutil.rmtree(p, ignore_errors=True)
            print(f"  已删除 {d}")
    for f in os.listdir(ROOT):
        if f.endswith(".spec") and f != "Shotpad.spec" and f != "Shotpad-Setup.spec":
            os.remove(os.path.join(ROOT, f))
            print(f"  已删除 {f}")


def install_deps():
    """安装打包依赖"""
    print("=== 安装依赖 ===")
    subprocess.run(
        [sys.executable, "-m", "pip", "install", "pyinstaller", "pywebview", "pystray", "qrcode"],
        check=True, capture_output=False
    )


def build_exe():
    """PyInstaller 打包 launcher.py → Shotpad.exe"""
    print("=== PyInstaller 打包 ===")
    launcher = os.path.join(ROOT, "launcher.py")

    # 收集 hidden imports
    hidden = [
        "uvicorn.logging", "uvicorn.loops.auto", "uvicorn.protocols.http.auto",
        "fastapi", "aiofiles", "pydantic", "python_multipart", "httpx", "PIL",
        "webview", "webview.platforms.winforms",
        "clr", "pythonnet",  # pywebview WinForms 后端依赖
        "requests",
        "pystray", "pystray._win32", "pystray._util", "six",  # 系统托盘
        "qrcode", "qrcode.main", "qrcode.constants", "qrcode.util",  # 局域网二维码
        # 外置 main.py / server/ 会随在线更新替换，运行环境必须提前带齐它们可能新引入的模块
        "html.parser", "openpyxl",
    ]

    cmd_parts = [
        "pyinstaller",
        "--onefile",
        "--console",
        "--noconfirm",
        f"--name={APP_NAME}",
        f"--icon=static/images/icon.ico",
    ]
    for h in hidden:
        cmd_parts.append(f"--hidden-import={h}")
    cmd_parts.append(f'"{launcher}"')

    cmd = " ".join(cmd_parts)
    run(cmd)

    # 复制到 dist-desktop
    os.makedirs(DIST_DESKTOP, exist_ok=True)
    src_exe = os.path.join(ROOT, "dist", f"{APP_NAME}.exe")
    if not os.path.exists(src_exe):
        print("❌ PyInstaller 打包失败，未找到 dist/NOVAI.exe")
        sys.exit(1)
    shutil.copy(src_exe, os.path.join(DIST_DESKTOP, f"{APP_NAME}.exe"))
    print(f"✅ Shotpad.exe → {DIST_DESKTOP}")


def copy_assets():
    """复制业务文件到 dist-desktop"""
    print("=== 复制业务文件 ===")

    # 可更新文件
    for f in ["main.py", "app.py", "VERSION", "requirements.txt",
              "安装即梦CLI.bat", "登录即梦CLI.bat"]:
        src = os.path.join(ROOT, f)
        if os.path.isfile(src):
            shutil.copy2(src, os.path.join(DIST_DESKTOP, f))

    # 目录（排除测试图片、API 配置、日志等敏感/临时文件）
    COPY_IGNORE = shutil.ignore_patterns(
        "*.pyc", "__pycache__",
        "test-*.png", "tmp_*.png", "*.log", ".env",
    )
    for folder in ["static", "server", "tools", "packages", "config"]:
        src = os.path.join(ROOT, folder)
        dst = os.path.join(DIST_DESKTOP, folder)
        if os.path.isdir(dst):
            shutil.rmtree(dst, ignore_errors=True)
        if os.path.isdir(src):
            shutil.copytree(src, dst, ignore=COPY_IGNORE)

    # assets（排除 input/output/uploads + 测试图片/日志，安装后运行时创建）
    # models（HD 高清放大运行时、深度动作捕捉模型）按需下载，不打进安装包；
    # 抠图 / 补全模型（BiRefNet / LaMa）与拆分用的 onnxruntime 已下线，不再随包也不再按需下载
    ASSET_SKIP_ITEMS = {"input", "output", "uploads", "models"}
    ASSET_IGNORE = shutil.ignore_patterns("*.pyc", "__pycache__", "test-*.png", "tmp_*.png", "*.log")
    dst_assets = os.path.join(DIST_DESKTOP, "assets")
    os.makedirs(dst_assets, exist_ok=True)
    for item in os.listdir(os.path.join(ROOT, "assets")):
        if item in ASSET_SKIP_ITEMS:
            continue
        # 跳过测试图片和日志等临时文件
        if any(fnmatch.fnmatch(item, pat) for pat in ("test-*.png", "tmp_*.png", "*.log")):
            continue
        src_p = os.path.join(ROOT, "assets", item)
        dst_p = os.path.join(dst_assets, item)
        if os.path.isfile(src_p):
            shutil.copy2(src_p, dst_p)
        elif os.path.isdir(src_p):
            if os.path.isdir(dst_p):
                shutil.rmtree(dst_p, ignore_errors=True)
            shutil.copytree(src_p, dst_p, ignore=ASSET_IGNORE)

    print(f"✅ 业务文件已复制到 {DIST_DESKTOP}")


def build_installer():
    """NSIS 编译安装包"""
    print("=== NSIS 编译安装包 ===")
    nsi_path = os.path.join(ROOT, "installer.nsi")

    # 查找 makensis
    makensis_paths = [
        r"C:\Program Files (x86)\NSIS\makensis.exe",
        r"C:\Program Files\NSIS\makensis.exe",
    ]
    makensis = None
    for p in makensis_paths:
        if os.path.isfile(p):
            makensis = p
            break

    if not makensis:
        # 尝试从 PATH 找
        try:
            result = subprocess.run(["where", "makensis"], capture_output=True, text=True, check=False)
            if result.returncode == 0:
                makensis = result.stdout.strip().split("\n")[0]
        except Exception:
            pass

    if not makensis:
        print("⚠️  未找到 NSIS，跳过安装包编译")
        print("   请安装 NSIS: https://nsis.sourceforge.io/Download")
        return

    # 从 VERSION 文件读取版本号，传给 NSIS（installer.nsi 用 !ifndef 兜底）
    version = ""
    version_file = os.path.join(ROOT, "VERSION")
    if os.path.isfile(version_file):
        try:
            with open(version_file, encoding="utf-8") as f:
                version = f.read().strip().splitlines()[0].strip()
        except Exception:
            pass
    if not version:
        version = "1.0.84"
    print(f"  版本号: {version}")

    run(f'"{makensis}" /DPRODUCT_VERSION="{version}" "{nsi_path}"')
    print(f"✅ 安装包已生成到 {DIST_DESKTOP}")


def main():
    os.chdir(ROOT)

    print(f"=== Shotpad 桌面版构建 ===")
    print(f"平台: {platform.system()}")
    print(f"目录: {ROOT}")
    print()

    try:
        install_deps()
        clean()
        # 先备随包 Codex：缺件/校验失败要在 PyInstaller 那步之前就失败（少等十几分钟）
        stage_codex()
        build_exe()
        copy_assets()
        build_installer()

        print()
        print("=" * 50)
        print("✅ 构建完成！")
        print(f"   EXE: {os.path.join(DIST_DESKTOP, APP_NAME + '.exe')}")
        print(f"   安装包: {DIST_DESKTOP}")
        print("=" * 50)
    except subprocess.CalledProcessError as e:
        print(f"\n❌ 构建失败: {e}")
        sys.exit(1)


if __name__ == "__main__":
    main()
