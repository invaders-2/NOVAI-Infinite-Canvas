<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="static/images/logo_light_512.png">
  <img src="static/images/logo_512.png" width="92" alt="Shotpad" />
</picture>

<h1>Shotpad · Infinite Canvas AI Creation Platform</h1>

<p>Generate images and video on an infinite canvas, wire up workflows with nodes, and let the canvas agent do the work.</p>

<a href="https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases"><img src="static/images/badges/release.svg" alt="release: v2.0.43" /></a> <img src="static/images/badges/platform.svg" alt="platform: Windows | macOS | Linux" /> <img src="static/images/badges/quickstart.svg" alt="quickstart: 3 commands" /> <img src="static/images/badges/readme.svg" alt="README: 中文 | English" />

<p><a href="https://shotpad.cn">Website</a> · <a href="https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases">Download</a> · <a href="https://shotpad.cn/docs">Docs</a> · <a href="#recent-updates">Changelog</a></p>

<p><a href="README.md">简体中文</a> · <strong>English</strong></p>

</div>

**Shotpad 2.0** folds generation, editing, batch production and asset management into a single infinite canvas: nodes are the workflow, the agent is the operator, and models swap on demand.

---

## Contents

- [Screenshots](#screenshots)
- [Introduction](#introduction)
- [Highlights](#highlights)
- [Quick Start](#quick-start)
- [AI Models](#ai-models)
- [Updates and Mirrors](#updates-and-mirrors)
- [Desktop Client (Electron)](#desktop-client-electron)
- [FAQ](#faq)
- [Recent Updates](#recent-updates)
- [License](#license)

---

## Screenshots

| Home | Smart Canvas |
|:---:|:---:|
| <img src="static/images/screenshots/home.png" width="440" alt="Home" /> | <img src="static/images/screenshots/canvas.png" width="440" alt="Smart Canvas" /> |
| Default model, recent canvases and templates | Node-based workflows |

| Canvas Agent | Model Menu |
|:---:|:---:|
| <img src="static/images/screenshots/agent.png" width="440" alt="Canvas Agent" /> | <img src="static/images/screenshots/models.png" width="440" alt="Model Menu" /> |
| One sentence in, live execution and result review | Provider and model list with the effort slider |

| Image Studio |
|:---:|
| <img src="static/images/screenshots/studio.png" width="900" alt="Image Studio" /> |
| Result review: inspect each image, locate it on the canvas, regenerate |

| Settings | Dark Theme |
|:---:|:---:|
| <img src="static/images/screenshots/settings.png" width="440" alt="Settings" /> | <img src="static/images/screenshots/dark.png" width="440" alt="Dark Theme" /> |
| General, appearance, memory and API settings | The same frosted glass in dark theme |

---

## Introduction

Shotpad is a workbench that puts AI generation onto one infinite canvas. Images, videos, audio, text and groups are all nodes: drag them, resize them, connect them. Generations land on the canvas as nodes, and upstream results flow straight downstream. Posters, batch image runs, storyboards and clip edits all happen on the same canvas.

In 2.0 the canvas assistant is a real acting agent. State a goal and it plans across multiple turns, hands you a plan card, waits for confirmation, then creates nodes, wires them, runs generations and checks tasks on its own — every step visible on the canvas, the whole run rollbackable. Image and web-search results open in an image-studio layout for per-image review, problem locating and regeneration.

Models are covered by a built-in ModelScope free tier that works out of the box, or by connecting your own OpenAI-compatible relay, APIMart, Gemini, Volcengine Ark, RunningHub, CLI tools and Lovart. The desktop build wraps everything in Electron with its own Chromium and three-source auto-update, while a Photoshop panel, a Chrome extension and LAN friends keep creation, capture and collaboration on one line.

---

## Highlights

### Canvas & Nodes

- **Infinite canvas** — images, videos, text and groups are all nodes; zoom and pan without limits, and stop shuttling files between tools.
- **Node workflows** — chain image, video and LLM nodes into a pipeline where upstream results feed downstream, so a repetitive multi-step job is configured once and reused.
- **Results land on canvas, @ brings them back** — generations become nodes automatically; type @ in the input (an inline chip in 2.0, and you can drag nodes, groups or stacks straight into the input) to use any node as reference material.
- **Template library** — portraits, e-commerce sets, multi-angle shots, posters, storyboards, try-on, white background and social covers, applied in one click.
- **Table-driven batch production** — one table drives batch image or video generation with per-row assets, prompts and real progress, stoppable at any time, and a single result node per batch.
- **Storyboards and editing timeline** — split a reference video into a storyboard by segment length and generate row by row; arrange clips on the editing timeline and export.

### Canvas Agent

- **Real multi-turn planning** — state a goal and the model plans and executes (create nodes, connect them, run generations, check tasks); plan mode shows a plan card and the impact of the change before anything runs.
- **Image studio and result review** — generations and web-search results open in a studio layout where you inspect each image, locate it on the canvas and regenerate it; references can be filtered by source and multi-selected into the canvas.
- **One-click regeneration** — when a review finds problems it asks "regenerate?" and can redo every flawed image in one go.
- **Send queue** — up to five instructions queue up while the agent is busy, each editable or pushed to the front.
- **Seven web image sources** — Huaban, Duitang, Bing, 360, Bing Global, Pinterest and ArtStation, with optional system-proxy support.
- **Skills, memory and rollback** — built-in skills can be inspected and imported, the memory library keeps preferences across sessions, and any run can be rolled back as a whole.

### Models & Generation

- **ModelScope free tier out of the box** — image, video and chat generation work right after install, no keys required.
- **Many platforms** — OpenAI-compatible relays, APIMart, native Gemini, Volcengine Ark, RunningHub, CLI tools (Jimeng, Codex, Antigravity) and the Lovart design agent.
- **Effort and quality sliders** — the home page, the canvas agent and node parameters share one "faster ↔ stronger" slider with a recommended setting and one-tap reset; the quality setting is a slider too.
- **Frosted-glass model menu** — a two-level flyout whose second panel opens to the left of the provider list and switches as you hover, identical in light and dark.
- **Only configured providers appear** — a provider without a key never shows up in generation nodes and is never treated as the default.
- **Audio node** — generate speech, music and sound effects from text with Suno, FlowMusic and Seed Audio 1.5; use reference media for stem separation and video dubbing, priced per minute.

### Editing & Local Tools

- **Cutout** — the default path uses the image API with a green screen; high-quality cutout runs RMBG-2.0 locally with edge refinement (about 349 MB downloaded on first use).
- **HD upscale** — local Real-ESRGAN upscales offline to 2K / 4K, and images already near the target resolution fall back to high-quality resampling (about 50 MB on first use).
- **Face blur** — local YuNet detection blurs every face in a video in one click.
- **Color grading and lossless editing** — five parameter groups (light, color, curves, detail, effects) with a draggable before/after divider; lossless editing changes color and local effects without regenerating.

### Desktop & Extensions

- **Electron desktop app** — bundled Chromium on Windows, macOS and Linux; shares its data directory with the web build, updates from three sources, and self-replaces its bundle on macOS.
- **Photoshop panel** — an asset connector that moves canvas assets into and out of Photoshop documents.
- **Chrome extension** — imports local assets and sends material from the web to the canvas in one click.
- **LAN friends and chat** — six-character friend codes with UDP auto-discovery; send text and canvases to friends, with a corner notification for new messages.
- **Accounts and profiles** — custom nicknames and avatars shown consistently across the app, with friends, profile, theme and settings in one user menu.

---

## Quick Start

### Download & Install

No Python, no environment setup — grab the installer for your platform from [Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases):

| Platform | Installer | Notes |
|----------|-----------|-------|
| Windows | `Shotpad-Setup-<version>.exe` | Classic installer, small download |
| Windows | `Shotpad-Electron-Setup-<version>.exe` | Electron build with Chromium and auto-update; lets you choose the install folder |
| macOS | `Shotpad-Setup-<version>.dmg` | Classic installer, drag into Applications |
| macOS | `Shotpad-<version>-arm64.dmg` | Electron build with Chromium and auto-update |

**Windows** — run the installer and follow the wizard, launch "Shotpad" from the desktop, and the browser opens `http://127.0.0.1:3000/`.

> **The Windows Electron installer is per-current-user only, and lets you pick the install folder** (defaults to your user folder; any writable folder such as `D:\NOVAI` works). It never requests elevation, so installing for all users / into Program Files via UAC is not supported — silent updates would not be able to write there. Later updates still install silently into that same folder — no wizard, and `%APPDATA%\NOVAI` is untouched.

**macOS** — open the DMG, drag `Shotpad.app` into Applications, double-click it, and the browser opens `http://127.0.0.1:3000/`.

Both builds share the same data directory, so you can switch between them at any time — see [Desktop Client (Electron)](#desktop-client-electron).

> **On first launch macOS may say "unidentified developer" or even "Shotpad is damaged" — this is expected.** The installer is not signed with an Apple Developer certificate, so Gatekeeper blocks it; the file is fine. Any of these works:
> - Right-click `Shotpad.app` → "Open" → "Open" again;
> - System Settings → Privacy & Security → "Open Anyway";
> - In Terminal: `sudo xattr -rd com.apple.quarantine /Applications/Shotpad.app`.
>
> To check the download first, run `shasum -a 256 Shotpad-<version>-arm64.dmg` (compare with the sha256 on the Release page) or `hdiutil verify <dmg>`. If it still reports damage after clearing quarantine, add `sudo codesign --force --deep --sign - /Applications/Shotpad.app`.

### Run from Source

```bash
git clone https://github.com/invaders-2/NOVAI-Infinite-Canvas.git
cd NOVAI-Infinite-Canvas
pip install -r requirements.txt
python main.py
```

Python 3.10+ is required, and the app serves `http://127.0.0.1:3000/` by default. The port comes from the `NOVAI_PORT` environment variable (3000 if unset):

```bash
NOVAI_PORT=3001 python main.py
```

---

## AI Models

A built-in **ModelScope** free API works right out of the box:

| Type | Model | Notes |
|------|-------|-------|
| Chat | Qwen3-235B | Tongyi Qianwen flagship for reasoning and writing |
| Chat | Qwen3-VL-235B | Multimodal, can analyse images |
| Image | Qwen-Image-2512 | Best Chinese text rendering, first choice for posters |
| Image | FLUX.2-klein-9B | Best overall visual quality |
| Image | Z-Image-Turbo | Fast generation in 1-2 seconds |
| Image | Qwen-Image-Edit-2511 | Edit images by describing the change |
| Video | agnes-video-2.5 | Free video generation |

The model list follows upstream releases; the table above is the current built-in selection.

Beyond the free tier, "API Settings → Add platform" connects providers from your own accounts. Model names are maintained per provider and never swapped between them:

| Protocol | Platforms |
|----------|-----------|
| OpenAI-compatible | Relays and official-compatible endpoints (gpt-image, Nano Banana, …); presets: Agnes AI, EXELLOME, FHL, VIP-GPT |
| Async protocol | APIMart |
| Native Gemini | Google Gemini (images via `/v1beta`) |
| Ark | Volcengine (Doubao Seedream images, Seedance video) |
| RunningHub | OpenAPI workflows |
| CLI | Jimeng CLI, OpenAI Codex CLI, Antigravity CLI |
| Design agent | Lovart (Access Key / Secret Key signing) |

Provider dropdowns list only platforms **with a configured key**; unconfigured providers never appear in generation nodes and are never chosen as the default.

---

## Updates and Mirrors

Installers and update sources:

| Platform | URL |
|----------|-----|
| GitHub | https://github.com/invaders-2/NOVAI-Infinite-Canvas |
| Gitee | https://gitee.com/invaders/novai |
| ModelScope | https://modelscope.cn/models/bllack/NOVAI-releases |

On startup the app checks all three sources for the latest version, notifies you and upgrades in one click. The ModelScope repository keeps installers under `electron-release/`, which is also where the desktop client pulls mirror updates.

> **Gitee split archives** — Gitee's free tier caps attachments at 100 MB, so installers are uploaded in parts (`.part00` / `.part01`). Merge them before installing:
> - Windows (CMD): `copy /b Shotpad-Setup-*.exe.part00 + Shotpad-Setup-*.exe.part01 Shotpad-Setup-*.exe`
> - macOS (Terminal): `cat Shotpad-Setup-*.dmg.part00 Shotpad-Setup-*.dmg.part01 > Shotpad-Setup-*.dmg`
> - Or download the ready-to-run installer from [GitHub Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases)

The Electron client updates in this order: GitHub Releases (primary) → ModelScope mirror (automatic fallback when the check fails on Chinese networks) → Gitee Release (manual download backup). Downloads show a percentage, failures roll back to the previous version, and macOS can self-replace its bundle since 2.0.03.

---

## Desktop Client (Electron)

- **Bundled Chromium engine** — identical behaviour on Windows, macOS and Linux, no more differences between system WebViews.
- **Shares data with the web build** — same port 3000 and the same data directory (Windows `%APPDATA%/NOVAI`, macOS `~/NOVAI`), so canvases, settings and chat history are shared; if the classic build is already running, the desktop app reuses its backend instead of starting a second one.
- **Three-source auto-update** — GitHub Releases first, the ModelScope mirror when the check fails on Chinese networks, and Gitee Release as a manual fallback.
- **macOS self-replacement** — after downloading, the app quits, swaps its own bundle, clears quarantine and reopens; failures roll back automatically.
- Source and build notes live in `desktop/README.md`.

---

## FAQ

| Platform | Issue | Solution |
|----------|-------|----------|
| Windows | App will not open after install | Check whether the firewall blocks it, then try running as administrator |
| Windows | Port 3000 is taken | Close the program using it, or set `NOVAI_PORT=3001` before launching (the legacy `DEPLOY_RUN_PORT` is an alias) |
| Windows | Dependency install fails | Install Python 3.10+ with "Add Python to PATH" checked |
| Windows | Antivirus false positive | Add the Shotpad install directory to the antivirus whitelist |
| macOS | "Cannot be opened because it is from an unidentified developer" | Normal for an unsigned build: right-click the app → "Open" → "Open" again, or System Settings → Privacy & Security → "Open Anyway" |
| macOS | "App is damaged and can't be opened" | Verify the download with `shasum -a 256` / `hdiutil verify`, then `sudo xattr -rd com.apple.quarantine /Applications/Shotpad.app`; if it persists, add `sudo codesign --force --deep --sign - /Applications/Shotpad.app` |
| macOS | Port 3000 is taken | Find the process with `lsof -i :3000` and `kill <PID>`, or set `NOVAI_PORT=3001` |
| macOS | Dependency issues when running from source | Confirm 3.10+ with `python3 --version`, then `pip3 install -r requirements.txt` |

---

## Recent Updates

### v2.0.43 · December 31, 2026

- **Built-in Canvas Agent overhaul** — unified onto Shotpad's native built-in engine (no external engine download), adding 200% zoomed region inspection and hotspot diff checks, automatic stop-loss model switching on failed reviews, multi-step DAG orchestration, commercial model pre-selection, automatic 4K/aspect inheritance, and idempotent retries on transient 5xx/429 errors.
- **Full Timeline Editor upgrade** — full-screen, half-docked, and quick-cut modes with macOS/Windows titlebar safe areas; adds 16 subtitle styles with bilingual translation, 9 styled text presets, 25 transitions, an independent color grading track (47 presets, `.cube` 3D LUT, reference color transfer, HSL), AI soundtrack generation, local zero-credit stem separation, smart rough-cut, and an embedded timeline editing agent.
- **Standalone Script Generator & multi-table batch upgrades** — new Script Generator node with script/character/manual entry, 3-stage full-screen storyboard editor, asset extraction, bilingual translation, one-click send to timeline, and batch image/video workflows; multi-table batch generation upgrades to 2K default with 4K/aspect/model pass-through and stable row identity guards.
- **New models, canvas polish & Shotpad unification** — adds FLUX 3.1, Hy-Image 3.5, Seedance 2.6 Flash, Midjourney V9 params, Bach 1.0 Pro, MAGI-2.5, H3-Highspeed, and Muse 2.0; fixed toolbar positions with frosted tooltips, compact node editors, wider macOS top drag/zoom band, unified Shotpad CLI/MCP/installer naming, and readable Chinese messages for pre-generation content reviews.

### v2.0.42 · December 28, 2026

- **"No face swap" no longer misread** — negated prompt wording such as "不换脸" is no longer blocked as a face-swap request by the content rules.
- **Clearer generation errors** — fixed a bug where some upstream 400 errors were replaced by a "raw_text is not defined" script error; the real failure reason is shown again.

### v2.0.41 · December 25, 2026

- **OpenAI Responses API & automatic fallback** — custom API providers now support `/v1/responses` (text, multimodal images, tool calls, streaming), auto-fallback when `/v1/chat/completions` returns `chat_completions_disabled`, and expose a manual toggle in API Settings.
- **One-time portrait replacement agreement** — first-time portrait/character-consistency replacement prompts a one-time compliance acknowledgment dialog before generating; once signed, future runs proceed seamlessly.
- **Seedream 5.5 source ratio & face-swap edge fixes** — `seedream-5-5` keeps the original 4:5 aspect ratio and selected 2K resolution tier without false 3:4 notices; fixed quoted canvas image reference reversal, multi-part replacements (e.g. face + hairstyle), and trailing requirements after "keep everything else unchanged, but…".

### v2.0.40 · December 25, 2026

- **Shotpad MCP naming** — server name `shotpad-canvas`, tools `shotpad_*`; legacy config remains compatible with one-click migration in MCP Center.
- **Prompt normalization** — custom-key mode now normalizes face-swap wording into character-consistency prompts and handles the canvas reference-order prefix correctly.
- **AI character menu & terms** — the AI character submenu uses the new ComboMenu transition layer; Terms updated December 25, 2026.

### v2.0.39 · December 24, 2026

- **Waffo checkout & terms** — top-up copy switched to Waffo supporting WeChat Pay, Alipay, Visa, Mastercard, Apple Pay, and Google Pay; updated Terms & Acceptable Use policies.
- **Native desktop polish** — macOS auto-updater seamlessly renames legacy `Shotpad.app` to `Shotpad.app` with rollback safety; menubar tray icon tuned to 14pt optical scale; unified wordmark optical sizing across titlebar, splash screen, and dialogs; animated V6 morph logo on the login gate.
- **Dual-theme materials & micro-interactions** — higher dark-mode muted text contrast, GPU-composited modal scrims across 13 dialogs, softer light-mode canvas shadows, instant tooltip dismissal on press/open, and theme-matched initial backgrounds to prevent tab-switch flicker.

### v2.0.38 · December 23, 2026

- **Shotpad brand upgrade** — new desktop icon, official vector wordmark, and light/dark V6 infinite-canvas loading animation; existing local data, login sessions, and legacy links stay compatible.
- **Canvas & timeline polish** — expanded timeline editor now opens in the unified 1280×800 dialog with safe-area padding; clicking the top-left canvas logo returns directly to the canvas list without flashing the legacy view.
- **Layer split & video regen** — colored text layers are recognized during split and image layers can be converted to editable text in one click; changing only aspect ratio or duration keeps the previous video seed; smoother toolbar hover and two-step confirmation for re-runs.

### v2.0.37 · December 21, 2026

- **Top-up page** — when the payment page fails to open or takes over 8 seconds, show a hint and let you copy the original checkout link into your browser; the button shows "Opening…" and repeated clicks are ignored.
- **Fixes** — late order results after leaving the top-up page no longer open the payment page or enter the waiting screen; double clicks no longer send duplicate requests.
- **Update & onboarding** — fix the standalone update window sometimes not showing; restore the first-run quick start guide; change the username placeholder to neutral wording.

### v2.0.36 · December 19, 2026

- **Seed Audio 1.5** — audio nodes now support text-to-audio, stem separation and video dubbing, with reference audio, image or video; transparent per-minute pricing.
- **Top-up** — the waiting window grows from 3 to 30 minutes without countdowns or red warnings; a timed-out payment can reopen the checkout page, and declined Alipay payments get guidance.
- **Top-up packs** — show a CNY reference price and accepted payment methods, load in parallel with skeletons, and no longer hard-code "most popular".
- **Fixes** — some unknown models in the diamond tier no longer report the HTTP 503 "no available price" error; new Creem customers no longer use internal usernames as their checkout full name.

### v2.0.35 · December 19, 2026

- **Unified smart canvas** — new, recent and shared copies all open in one smart canvas; the asset library can jump to a node and paste multiple assets in one go.
- **Audio node upgrade** — Suno advanced parameters (version, Max mode, style weight, weirdness, vocal gender, negative tags and more), duration slider and lyric modes; new Suno v6.1 / v6.1-wild and FlowMusic Lyria 4 versions.
- **New models** — Seedance 2.6 video; HappyWan Prime 4K / 4K HDR; Muse image / video renamed.
- **Polishing** — RGB dot-matrix generation effects, scrollable reference thumbnails, frosted-glass zoom bar and minimap.

### v2.0.34 · December 15, 2026

- **Cloud collaboration** — invite friends or share a link into the same canvas, see live edits and cursors, and sync media.
- **Full-screen prompt editor** — open a node editor full screen, copy the prompt in one click, and still edit model and parameters.
- **Public templates** — ten new fashion Lookbook sets; Seedream 5.5 4K, HappyWan, Kling 4.5 Preview, PixVerse V7 and more.

Updates from 2.0.07 to 2.0.33 are on [Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases).

Full history, installers and checksums are on [Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases).

---

## License

This project is released under the [PolyForm Noncommercial License 1.0.0](LICENSE).

- **Free to use** for personal learning, research, hobby projects, teaching, and non-profit or charitable purposes, including modifying the source for your own use.
- **Commercial use requires a license**: using the software in a business, offering paid services or products built on it, selling it or derivatives, or bundling it into commercial software requires prior written permission from the author.
- **Keep the notices**: redistributing the original or modified versions must retain this license and copyright notices.

> **Version note**: v2.0.04 and earlier were released under AGPL-3.0, and anyone who obtained those versions may continue to use them under AGPL-3.0 (including commercially). Versions from this commit onward are under PolyForm Noncommercial 1.0.0. For commercial licensing or partnership, contact the maintainer via GitHub Issues or [@invaders-2](https://github.com/invaders-2).
