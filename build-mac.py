#!/usr/bin/env python3
"""Shotpad Mac 桌面版一键构建脚本

在 macOS 上运行： python3 build-mac.py

流程：
1. 安装依赖（pyinstaller, pywebview, pyobjc）
2. PyInstaller --windowed --onedir 生成 Shotpad.app
3. 复制外置业务文件（main.py, static/, tools/ 等）到 .app/Contents/MacOS/
4. 修正 Info.plist（版本号、Bundle ID、最小系统版本）
5. ad-hoc 签名（由里到外，不用 --deep；签完再校验 app seal / 每个 Mach-O / 随包 Codex 哈希；
   任何一步失败都终止构建，不发布坏签名产物）
6. hdiutil 生成 .dmg 安装包

设计要点：
- 用 onedir 而非 onefile：launcher.py 的 get_app_dir() 在 onedir 下返回
  os.path.dirname(sys.executable) = .app/Contents/MacOS/，外置 main.py
  放这里，在线更新只替换业务代码，不重新打包 .app
- 外置文件 = 可更新文件；内置进二进制的 = 不轻易变的依赖
"""

import os
import re
import sys
import shutil
import subprocess
import platform
import tempfile

ROOT = os.path.dirname(os.path.abspath(__file__))
DIST = os.path.join(ROOT, "dist-desktop")
APP_NAME = "Shotpad"
APP_DISPLAY = "Shotpad 智能画布"
BUNDLE_ID = "com.novai.desktop"

# 随包 Codex：目录名 / 清单名 / 二进制名 / 查找根目录都来自
# server/agent_engine/codex-bundle-spec.json（与 Electron 壳、launcher.py 同一份规则）。
PREPARE_CODEX = os.path.join(ROOT, "desktop", "scripts", "prepare-codex.js")
VERIFY_CODEX_BUNDLE = os.path.join(ROOT, "desktop", "scripts", "verify-codex-bundle.js")


def run(cmd, cwd=None):
    cwd = cwd or ROOT
    print(f"  $ {cmd}")
    subprocess.run(cmd, shell=True, cwd=cwd, check=True)


def read_version():
    vf = os.path.join(ROOT, "VERSION")
    if os.path.isfile(vf):
        try:
            with open(vf, encoding="utf-8") as f:
                return f.read().strip().splitlines()[0].strip()
        except Exception:
            pass
    return "1.0.0"


def codex_platform():
    """本机 → 随包平台名；不支持的机器直接让构建失败（不装一个没引擎的包）。"""
    machine = platform.machine().lower()
    if machine in ("arm64", "aarch64"):
        return "darwin-arm64"
    if machine in ("x86_64", "amd64"):
        return "darwin-x64"
    return ""


def node_bin():
    found = shutil.which("node")
    if not found:
        print("❌ 找不到 node：随包 Codex 由 desktop/scripts/prepare-codex.js 准备，需要 Node.js（含 npm）")
        sys.exit(1)
    return found


def stage_codex(app_path):
    """取本平台那一份引擎 → Shotpad.app/Contents/Resources/novai-agent/（与 Electron 包同名同布局）。"""
    print("=== 准备随包 Codex ===")
    key = codex_platform()
    if not key:
        print(f"❌ 不支持的本机架构 {platform.machine()}（只支持 darwin-arm64 / darwin-x64）")
        sys.exit(1)
    resources = os.path.join(app_path, "Contents", "Resources")
    node = node_bin()
    run(f'"{node}" "{PREPARE_CODEX}" --platform {key} --stage "{resources}"')
    verify_codex(resources, key)
    print(f"✅ 随包 Codex → {os.path.join(resources, 'novai-agent')}（{key}）")
    return key


def verify_codex(resources, key):
    """缺件 / 串平台 / 哈希不符直接让构建失败（与 CI 的 verify-codex-bundle 同一步）。"""
    run(f'"{node_bin()}" "{VERIFY_CODEX_BUNDLE}" --platform {key} --resources "{resources}"')


def install_deps():
    """安装 Mac 打包依赖"""
    print("=== 安装依赖 ===")
    subprocess.run(
        [sys.executable, "-m", "pip", "install",
         "pyinstaller", "pywebview", "pyobjc"],
        check=True, capture_output=False,
    )


def clean():
    print("=== 清理旧产物 ===")
    for d in ["build", "dist"]:
        p = os.path.join(ROOT, d)
        if os.path.isdir(p):
            shutil.rmtree(p, ignore_errors=True)
            print(f"  已删除 {d}")
    for f in os.listdir(ROOT):
        if f.endswith(".spec") and f != "Shotpad.spec":
            os.remove(os.path.join(ROOT, f))
            print(f"  已删除 {f}")


def build_app():
    """PyInstaller 打包 launcher.py -> Shotpad.app（onedir, windowed）"""
    print("=== PyInstaller 打包 ===")
    launcher = os.path.join(ROOT, "launcher.py")

    hidden = [
        "uvicorn.logging", "uvicorn.loops.auto", "uvicorn.protocols.http.auto",
        "uvicorn.protocols.websockets.auto", "websockets",
        "fastapi", "aiofiles", "pydantic", "python_multipart", "httpx", "PIL",
        "webview", "webview.platforms.cocoa",
        "requests", "qrcode", "pystray", "pystray._darwin",
        # 外置 main.py / server/ 会随在线更新替换，运行环境必须提前带齐它们可能新引入的模块
        "html.parser", "openpyxl",
    ]

    cmd_parts = [
        "pyinstaller",
        "--windowed",       # 生成 .app bundle，无终端窗口
        "--onedir",         # 目录模式，外置 main.py 可放 .app/Contents/MacOS/
        "--noconfirm",
        f"--name={APP_NAME}",
        f'--icon={os.path.join(ROOT, "static", "images", "icon.icns")}'
        if os.path.exists(os.path.join(ROOT, "static", "images", "icon.icns"))
        else "",
    ]
    cmd_parts = [c for c in cmd_parts if c]
    for h in hidden:
        cmd_parts.append(f"--hidden-import={h}")
    cmd_parts.append(f'"{launcher}"')

    run(" ".join(cmd_parts))

    app_path = os.path.join(ROOT, "dist", f"{APP_NAME}.app")
    if not os.path.isdir(app_path):
        print("❌ PyInstaller 打包失败，未找到 dist/NOVAI.app")
        sys.exit(1)
    print(f"✅ {app_path}")
    return app_path


def copy_business_files(app_path):
    """复制外置业务文件到 .app/Contents/MacOS/（launcher.py 的 get_app_dir 指向这里）"""
    print("=== 复制业务文件 ===")
    macos_dir = os.path.join(app_path, "Contents", "MacOS")

    # 可更新的单个文件
    for f in ["main.py", "app.py", "VERSION", "requirements.txt"]:
        src = os.path.join(ROOT, f)
        if os.path.isfile(src):
            shutil.copy2(src, os.path.join(macos_dir, f))

    # 目录
    for folder in ["static", "server", "tools", "packages", "config"]:
        src = os.path.join(ROOT, folder)
        dst = os.path.join(macos_dir, folder)
        if os.path.isdir(dst):
            shutil.rmtree(dst, ignore_errors=True)
        if os.path.isdir(src):
            shutil.copytree(src, dst,
                            ignore=shutil.ignore_patterns("*.pyc", "__pycache__"))

    # assets（不复制 input/output/uploads，运行时创建）
    dst_assets = os.path.join(macos_dir, "assets")
    os.makedirs(dst_assets, exist_ok=True)
    src_assets = os.path.join(ROOT, "assets")
    if os.path.isdir(src_assets):
        for item in os.listdir(src_assets):
            # models（HD 高清放大运行时、深度动作捕捉模型）按需下载，不打进安装包；
            # 抠图 / 补全模型（BiRefNet / LaMa）与拆分用的 onnxruntime 已下线，不再随包也不再按需下载
            if item in ("input", "output", "uploads", "models"):
                continue
            s = os.path.join(src_assets, item)
            d = os.path.join(dst_assets, item)
            if os.path.isfile(s):
                shutil.copy2(s, d)
            elif os.path.isdir(s):
                if os.path.isdir(d):
                    shutil.rmtree(d, ignore_errors=True)
                shutil.copytree(s, d,
                                ignore=shutil.ignore_patterns("*.pyc", "__pycache__"))

    # 即梦 CLI 脚本
    for f in ["安装即梦CLI.command", "登录即梦CLI.command"]:
        src = os.path.join(ROOT, f)
        if os.path.isfile(src):
            shutil.copy2(src, os.path.join(macos_dir, f))
            os.chmod(os.path.join(macos_dir, f), 0o755)

    print(f"✅ 业务文件已复制到 {macos_dir}")


def fix_info_plist(app_path, version):
    """修正 Info.plist：版本号、Bundle ID、最小系统版本、高分辨率支持"""
    print("=== 修正 Info.plist ===")
    plist_path = os.path.join(app_path, "Contents", "Info.plist")

    # 用 defaults write 或直接生成 plist
    # PyInstaller 已生成基础 Info.plist，这里补关键字段
    import plistlib
    try:
        with open(plist_path, "rb") as f:
            plist = plistlib.load(f)
    except Exception:
        plist = {}

    plist["CFBundleName"] = APP_DISPLAY
    plist["CFBundleDisplayName"] = APP_DISPLAY
    plist["CFBundleIdentifier"] = BUNDLE_ID
    plist["CFBundleShortVersionString"] = version
    plist["CFBundleVersion"] = version
    plist["LSMinimumSystemVersion"] = "10.13"
    plist["NSHighResolutionCapable"] = True
    plist["NSSupportsAutomaticGraphicsSwitching"] = True
    plist["LSUIElement"] = False  # 显示在 Dock
    plist["NSAppTransportSecurity"] = {
        "NSAllowsArbitraryLoads": True,  # 允许 http://127.0.0.1 本地
    }

    with open(plist_path, "wb") as f:
        plistlib.dump(plist, f)

    print(f"✅ Info.plist: version={version}, bundle={BUNDLE_ID}")


def _collect_regular_files(root):
    files = []
    for dirpath, _dirnames, names in os.walk(root):
        for name in names:
            path = os.path.join(dirpath, name)
            if os.path.islink(path):
                continue
            if os.path.isfile(path):
                files.append(path)
    return files


def _detect_machos(paths):
    """批量交给 file(1) 判定，避免 6000 多次进程启动；fat / thin 都算 Mach-O。"""
    if not paths:
        return set()
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", errors="surrogateescape", delete=False) as handle:
        handle.write("\n".join(paths) + "\n")
        list_path = handle.name
    try:
        result = subprocess.run(["file", "-b", "-f", list_path], capture_output=True, text=True, errors="replace")
    finally:
        os.unlink(list_path)
    lines = result.stdout.splitlines()
    if result.returncode != 0 or len(lines) != len(paths):
        # 行数对不上就逐个判定，不能静默漏签
        machos = set()
        for path in paths:
            probe = subprocess.run(["file", "-b", path], capture_output=True, text=True, errors="replace")
            if "Mach-O" in probe.stdout:
                machos.add(path)
        return machos
    return {path for path, desc in zip(paths, lines) if "Mach-O" in desc}


def _codesign_verify(path):
    result = subprocess.run(
        ["codesign", "--verify", "--strict", "--verbose=2", path],
        capture_output=True, text=True,
    )
    return result.returncode == 0, (result.stdout + result.stderr).strip()


def _codesign_sign(path):
    result = subprocess.run(
        ["codesign", "--force", "--sign", "-", path],
        capture_output=True, text=True,
    )
    if result.returncode != 0:
        raise RuntimeError((result.stdout + result.stderr).strip() or f"codesign 失败：{path}")


def _relocate_macos_dotted_dirs(app_path):
    """Contents/MacOS 是 codesign 的嵌套代码区：里面的普通文件也要有自己的签名，带点目录还会被
    当成 bundle 拒绝签名（static/updates/2.0.07 就是）。把含带点目录的顶层目录整体挪到
    Resources 再软链回原路径：对外访问路径不变，MacOS 里只剩符号链接。
    static 必须整个挪：Starlette 的 /static 会 realpath 挂载目录后再做包含检查，只挪子目录会 404。"""
    macos = os.path.join(app_path, "Contents", "MacOS")
    resources = os.path.join(app_path, "Contents", "Resources")
    offenders = set()
    for dirpath, dirnames, _names in os.walk(macos):
        for name in dirnames:
            path = os.path.join(dirpath, name)
            if os.path.islink(path):
                continue
            if "." in name:
                offenders.add(os.path.relpath(path, macos).split(os.sep)[0])
    moved = []
    for name in sorted(offenders):
        source = os.path.join(macos, name)
        target = os.path.join(resources, name)
        if os.path.exists(target):
            raise RuntimeError(f"Resources/{name} 已存在，无法安放 MacOS/{name}")
        shutil.move(source, target)
        os.symlink(os.path.relpath(target, macos), source)
        moved.append(name)
        print(f"  已把 MacOS/{name} 挪到 Resources/{name} 并软链回原路径（带点目录会被 codesign 当 bundle）")
    return moved


def _verify_app_bundle(app_path):
    return _codesign_verify(app_path)


def sign_app(app_path):
    """ad-hoc 签名：无开发者证书时也让 Gatekeeper 按未公证应用处理（首次需去系统设置里手动放行），
    而不是报“已损坏”。

    由里到外签：先补签名嵌套 Mach-O，再补签名 MacOS 下的普通文件（codesign 把该目录当嵌套代码区），
    最后才签 .app 本身。不用 --deep：--deep 会把 MacOS 里的 shell 脚本、带点目录也递归当代码/bundle 签，
    导致签名失败。已有有效签名的对象（尤其随包 Codex 的 OpenAI 签名）一律保留，只校验——重签会改字节，
    随包 sha256 就对不上锁定值了。
    """
    print("=== ad-hoc 签名（由内到外，不用 --deep）===")
    try:
        _relocate_macos_dotted_dirs(app_path)
        ok, detail = _verify_app_bundle(app_path)
        if ok:
            print("  已有有效签名，跳过重签")
            return True
        first_line = detail.splitlines()[0] if detail else "未知"
        print(f"  现有签名无效：{first_line}")

        contents = os.path.join(app_path, "Contents")
        macos = os.path.join(contents, "MacOS")
        main_executable = os.path.join(macos, os.path.basename(app_path)[:-4])
        files = _collect_regular_files(contents)
        machos = _detect_machos(files)

        kept = 0
        signed = 0
        for path in sorted(machos, key=lambda item: item.count(os.sep), reverse=True):
            # 主程序单独签会被当成 bundle 主二进制去校验整个 app（此时嵌套代码还没签完），
            # 交给最后的 .app 签名一起签。
            if path == main_executable:
                continue
            if _codesign_verify(path)[0]:
                kept += 1
                continue
            _codesign_sign(path)
            signed += 1
        print(f"  Mach-O {len(machos)} 个：保留已有签名 {kept} 个，新签 {signed} 个（主程序随 .app 一起签）")

        data_signed = 0
        for path in files:
            if not path.startswith(macos + os.sep):
                continue
            if path in machos or path == main_executable:
                continue
            if _codesign_verify(path)[0]:
                continue
            _codesign_sign(path)
            data_signed += 1
        print(f"  MacOS 下普通文件补签 {data_signed} 个（codesign 把该目录当嵌套代码区）")

        _codesign_sign(app_path)
        for _attempt in range(50):
            ok, detail = _verify_app_bundle(app_path)
            if ok:
                break
            match = re.search(r"In subcomponent: (.+)", detail)
            if not match:
                break
            extra = match.group(1).strip()
            if os.path.isdir(extra):
                raise RuntimeError(f"嵌套目录无法签名：{extra}")
            print(f"  补签 codesign 点名的嵌套代码：{os.path.relpath(extra, app_path)}")
            _codesign_sign(extra)

        if ok:
            print("✅ ad-hoc 签名完成，app seal 校验通过")
        else:
            print(f"⚠️  ad-hoc 签名后 app seal 仍未通过：{detail.splitlines()[0] if detail else '未知'}")
        return ok
    except Exception as exc:
        # 返回 False 后由 require_signed 终止构建，坏签名的产物不能发出去
        print(f"❌ ad-hoc 签名失败: {exc}")
        return False


def require_signed(app_path, stage):
    """签名/校验任何一步失败就让构建终止：坏签名的产物不能发出去（本机、CI 同一口径）。"""
    if not sign_app(app_path):
        print(f"❌ {stage} ad-hoc 签名失败，构建终止（不发布坏签名产物；失败原文见上）")
        sys.exit(1)
    if not verify_signed_app(app_path):
        print(f"❌ {stage} 签名校验失败，构建终止（不发布坏签名产物；失败原文见上）")
        sys.exit(1)


def verify_signed_app(app_path):
    """签名体检：app seal + 逐个 Mach-O 校验；--deep 只验不签，失败原文写日志。"""
    print("=== 签名校验 ===")
    contents = os.path.join(app_path, "Contents")
    files = _collect_regular_files(contents)
    machos = sorted(_detect_machos(files), key=lambda item: item.count(os.sep), reverse=True)

    app_ok, app_detail = _verify_app_bundle(app_path)
    print(f"  app seal：{'通过' if app_ok else '失败'}")
    if not app_ok:
        for line in app_detail.splitlines()[:8]:
            print(f"    {line}")

    bad = []
    for path in machos:
        path_ok, path_detail = _codesign_verify(path)
        if not path_ok:
            bad.append((path, path_detail))
    print(f"  Mach-O：{len(machos)} 个，通过 {len(machos) - len(bad)} 个，失败 {len(bad)} 个")
    for path, path_detail in bad:
        print(f"    ❌ {os.path.relpath(path, app_path)}：{path_detail.splitlines()[0] if path_detail else '未知'}")

    deep = subprocess.run(
        ["codesign", "--verify", "--deep", "--strict", "--verbose=2", app_path],
        capture_output=True, text=True,
    )
    if deep.returncode == 0:
        print("  --deep 校验：通过")
    else:
        print("  --deep 校验：失败（codesign --deep 的已知限制，不作为签名依据）")
        for line in (deep.stdout + deep.stderr).strip().splitlines()[:12]:
            print(f"    {line}")
    return app_ok and not bad


GATEKEEPER_NOTE_NAME = "打不开怎么办.txt"
GATEKEEPER_NOTE = """Shotpad 第一次打开被系统拦住了？按这三步来
========================================

macOS 15 起，苹果取消了「右键 → 打开」的绕过方式；
「仍要打开」只放在「系统设置」里，所以第一次会被拦一下。

1. 在「应用程序」里双击 Shotpad。
   系统会弹「Apple 无法验证“Shotpad”」，点「完成」
   （不要点「移到废纸篓」）。

2. 打开「系统设置」→「隐私与安全性」，
   把页面拉到最底部，会看到：
   「已阻止使用“Shotpad”，因为来自身份不明的开发者」。

3. 点「仍要打开」，输入电脑密码，再点一次「打开」。
   Shotpad 就会正常启动。

换新的安装包后可能需要再点一次；这份说明可以随手删掉。
"""


def write_gatekeeper_note(folder):
    """随 dmg 放一张三步说明：双击 → 系统设置 → 仍要打开（文案只提 Shotpad）。"""
    path = os.path.join(folder, GATEKEEPER_NOTE_NAME)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(GATEKEEPER_NOTE)
    os.chmod(path, 0o644)
    return path


def build_dmg(app_path, version):
    """用 hdiutil 生成 .dmg 安装包"""
    print("=== 生成 DMG ===")
    os.makedirs(DIST, exist_ok=True)
    dmg_path = os.path.join(DIST, f"Shotpad-Setup-{version}.dmg")

    # 先删旧 dmg
    if os.path.exists(dmg_path):
        os.remove(dmg_path)

    # 准备临时 dmg 目录，放 .app + Applications 软链接（拖拽安装）
    dmg_staging = os.path.join(ROOT, "dist", "dmg-staging")
    if os.path.isdir(dmg_staging):
        shutil.rmtree(dmg_staging, ignore_errors=True)
    os.makedirs(dmg_staging)

    # 复制 .app 到 staging
    staging_app = os.path.join(dmg_staging, f"{APP_NAME}.app")
    shutil.copytree(app_path, staging_app, symlinks=True)

    # copytree 会带上 xattr 里的嵌套签名；sign_app 先校验，签名有效就跳过重签，失效再补签。
    # 先签再拷会漏掉这一层检查（用户下载后 app seal 失效报“已损坏”）。
    require_signed(staging_app, "dmg 内的 app")

    # Applications 软链接（用户拖 .app 到 Applications）
    apps_link = os.path.join(dmg_staging, "Applications")
    if os.path.exists(apps_link):
        os.remove(apps_link)
    os.symlink("/Applications", apps_link)

    # 兜底：极端情况下（签名未被认可/用户机器策略更严）双击此脚本清除隔离属性
    fix_cmd = os.path.join(dmg_staging, "若提示已损坏双击我.command")
    with open(fix_cmd, "w", encoding="utf-8") as f:
        f.write("#!/bin/bash\n"
                "xattr -dr com.apple.quarantine /Applications/NOVAI.app 2>/dev/null\n"
                "xattr -dr com.apple.quarantine \"$HOME/Applications/NOVAI.app\" 2>/dev/null\n"
                "echo \"已清除 Shotpad 的隔离属性，请重新打开。\"\n"
                "read -n 1 -s -r -p \"按任意键关闭窗口...\"\n")
    os.chmod(fix_cmd, 0o755)

    # 首次打开的三步说明（Gatekeeper 的「仍要打开」只在系统设置里）
    write_gatekeeper_note(dmg_staging)

    # hdiutil create
    cmd = (
        f'hdiutil create -volname "{APP_DISPLAY}" '
        f'-srcfolder "{dmg_staging}" '
        f'-ov -format UDZO "{dmg_path}"'
    )
    run(cmd)

    # 清理 staging
    shutil.rmtree(dmg_staging, ignore_errors=True)

    if os.path.exists(dmg_path):
        print(f"✅ DMG: {dmg_path}")
    else:
        print("❌ DMG 生成失败")
        sys.exit(1)


def main():
    if platform.system() != "Darwin":
        print("❌ 此脚本需要在 macOS 上运行")
        print("   请在 Mac 上执行: python3 build-mac.py")
        sys.exit(1)

    version = read_version()
    os.chdir(ROOT)

    print(f"=== Shotpad Mac 桌面版构建 ===")
    print(f"版本: {version}")
    print(f"目录: {ROOT}")
    print()

    try:
        install_deps()
        clean()
        app_path = build_app()
        copy_business_files(app_path)
        codex_key = stage_codex(app_path)
        # 顺序要求：Info.plist 必须先改完再签名（改完 CFBundleIdentifier 后再签，签出来的
        # identifier 才和 plist 一致），签名之后不再改 bundle 内任何文件。
        fix_info_plist(app_path, version)
        require_signed(app_path, "dist 里的 app")
        # 签完必须再验一次：codesign 不许改到 Resources/novai-agent 里的字节（改了哈希就对不上锁定值）
        verify_codex(os.path.join(app_path, "Contents", "Resources"), codex_key)
        build_dmg(app_path, version)

        # 也复制一份 .app 到 dist-desktop（方便直接测试）；拷贝后同样需要重签。
        # 先删旧 app：symlinks=True + dirs_exist_ok=True 时，已存在的符号链接会让 copytree 报 File exists
        dist_app = os.path.join(DIST, f"{APP_NAME}.app")
        shutil.rmtree(dist_app, ignore_errors=True)
        shutil.copytree(app_path, dist_app, symlinks=True)
        require_signed(dist_app, "dist-desktop 里的 app")
        # 签名后再验一次：codesign 不许改到 Resources/novai-agent 里的字节（改了哈希就对不上锁定值）
        verify_codex(os.path.join(dist_app, "Contents", "Resources"), codex_key)

        print()
        print("=" * 50)
        print("✅ 构建完成！")
        print(f"   .app: {os.path.join(DIST, APP_NAME + '.app')}")
        print(f"   .dmg: {os.path.join(DIST, f'Shotpad-Setup-{version}.dmg')}")
        print("=" * 50)
        print()
        print("提示：")
        print("  - 首次打开会被 Gatekeeper 拦一次：点「完成」后到 系统设置 -> 隐私与安全性")
        print("    最底部点「仍要打开」并输密码（macOS 15 起没有右键打开的绕过）")
        print("  - dmg 里已附「打不开怎么办.txt」，就是上面三步")
        print("  - 如需签名: 换 Developer ID 身份重跑本脚本（由内到外签，不要用 codesign --deep）")
        print("  - 如需公证: xcrun notarytool submit Shotpad.dmg --keychain-profile XXX --wait")
    except subprocess.CalledProcessError as e:
        print(f"\n❌ 构建失败: {e}")
        sys.exit(1)


if __name__ == "__main__":
    main()
