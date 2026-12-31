<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="static/images/logo_light_512.png">
  <img src="static/images/logo_512.png" width="92" alt="NOVAI" />
</picture>

<h1>NOVAI · Infinite Canvas AI Creation Platform</h1>

<p>Generate images, video, audio and text on an infinite canvas, wire them into node workflows, and let the AI canvas assistant plan the work and carry it out on its own.</p>

<a href="https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases"><img src="static/images/badges/release.svg?v=2.0.43" alt="release: v2.0.43" /></a> <img src="static/images/badges/platform.svg" alt="platform: Windows | macOS | Linux" /> <img src="static/images/badges/readme.svg" alt="README: 中文 | English" />

<p><a href="https://www.novai.club">Website</a> · <a href="https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases">Download</a> · <a href="https://www.novai.club/docs.html">Docs</a></p>

<p><a href="README.md">简体中文</a> · <strong>English</strong></p>

</div>

**NOVAI 2.0.43** folds generation, editing, batch production and asset management into a single infinite canvas: nodes are the workflow, the assistant is the operator, and images, video, audio and text mix freely.

---

## Screenshots

| Home | Infinite Canvas · Node Workflow |
|:---:|:---:|
| <img src="static/images/screenshots/home.png?v=2.0.43" width="440" alt="Home" /> | <img src="static/images/screenshots/canvas.png?v=2.0.43" width="440" alt="Infinite Canvas · Node Workflow" /> |
| One sentence to start, recent canvases and handpicked templates | Reference, generated image and video nodes wired into one pipeline |

| AI Canvas Assistant | Assets & Network Drives |
|:---:|:---:|
| <img src="static/images/screenshots/agent.png?v=2.0.43" width="440" alt="AI Canvas Assistant" /> | <img src="static/images/screenshots/assets.png?v=2.0.43" width="440" alt="Assets & Network Drives" /> |
| Plans the steps itself, every step visible on the canvas | Personal assets, category filters and WebDAV / NAS drives |

| App Market | Dark Theme |
|:---:|:---:|
| <img src="static/images/screenshots/market.png?v=2.0.43" width="440" alt="App Market" /> | <img src="static/images/screenshots/dark.png?v=2.0.43" width="440" alt="Dark Theme" /> |
| Creative skills and Photoshop integration, added in one click | The same canvas in dark frosted glass |

---

## Introduction

NOVAI puts AI generation onto one infinite canvas. Images, videos, audio, text, 3D and groups are all nodes: drag them, resize them, connect them. Generations land on the canvas as nodes, and upstream results flow straight downstream. Posters, batch image runs, storyboards and clip edits all happen on the same canvas.

The canvas assistant is a real acting agent. State a goal and it plans across multiple turns, hands you a plan card, waits for confirmation, then creates nodes, wires them, runs generations and checks tasks on its own — every step visible on the canvas and the whole run can be rolled back. Results can be reviewed image by image, located back on the canvas and regenerated in one click.

The desktop build wraps everything in Electron with its own bundled runtime for Windows, macOS and Linux. Together with the asset library, the app market and cloud sharing, creation, sourcing and collaboration stay on one line.

---

## Highlights

### Canvas & Nodes

- **Infinite canvas** — image, video, audio, text, 3D and group nodes placed freely; zoom and pan without limits, and stop shuttling files between tools.
- **Node workflows** — chain nodes into a pipeline where upstream results feed downstream, so a repetitive multi-step job is configured once and reused.
- **Audio node** — generate speech, music and sound effects from text with Suno, FlowMusic and Seed Audio 1.5; use reference media for stem separation and video dubbing, priced per minute.
- **Results land on canvas, @ brings them back** — generations become nodes automatically; type @ in the input (an inline chip, and you can drag nodes, groups or stacks straight into the input) to use any node as reference material.
- **Template library** — e-commerce sets, posters, social covers, portraits, try-on, storyboards and character sheets, applied in one click.
- **Table-driven batch production** — one table drives batch image or video generation with per-row assets, prompts and real progress, stoppable at any time, with shot chaining across rows.
- **Editing timeline** — arrange video clips, stills and background music in order, trim the duration and export a finished film.

### AI Canvas Assistant

- **Real multi-turn planning** — state a goal and the model plans and executes (create nodes, connect them, run generations, check tasks).
- **Plan card before action** — it shows the plan and its impact first, and only starts once you confirm; modes cover collaborative, auto-advance and managed runs.
- **Every step visible, whole run reversible** — the process shows up on the canvas as it happens, and one action rolls the change back.
- **Result review and one-click regeneration** — inspect each image, locate it on the canvas and regenerate the problematic ones.
- **Send queue** — up to five instructions can wait while the assistant is busy; edit them or move one to the front.
- **Multi-source web image search** — Huaban, Duitang, Bing, 360, Bing International, Pinterest and ArtStation, with system-proxy support.
- **Skills and cross-session memory** — browse and import skills, and keep preferences across sessions in the memory library.

### Editing & Local Tools

- **Matting** — green-screen matting through the image API by default; high-quality matting runs a local model with edge refinement.
- **HD upscale** — local upscaling to 2K / 4K, falling back to high-quality scaling when the image is already close to the target.
- **Face blur** — local face detection blurs every face in a video in one click.
- **Color and lossless editing** — light, color, curves, detail and effects with a draggable before/after split; lossless editing changes color and local effects without regenerating.
- **Layer splitting** — install the component on demand and separate a finished image into editable layers.

### Assets, Ecosystem & Collaboration

- **Asset library** — four sources (asset library, canvas output, local uploads, network drives) with custom categories and batch management.
- **Network drives** — mount WebDAV / NAS and drag images into the canvas read-only, without downloading them first.
- **App market** — add official or market skills to the assistant in one click, or turn on the Photoshop integration to send a canvas image out for retouching and bring it back.
- **Cloud community** — browse public canvases, skills and prompts from everyone, and clone what you like into your own version.
- **Cloud canvas transfer and restore** — upload a canvas and pull it back on another computer after signing in to the same account.
- **Cloud friends and share links** — add friends by code and send canvas cards in chat; share links offer view-only, cloneable and save-as-template permissions with their own expiry.
- **Cloud collaboration** — invite friends or share a link into the same canvas to see live edits and cursors, with synced media.

### Desktop Client

- **Electron desktop app** — ships with its own runtime, so there is no Python to install and no environment to configure.
- **Ready on all three platforms** — Windows, macOS and Linux installers, each opening straight into a native window.
- **Automatic updates** — new versions download in the background and finish with a single restart.

---

## Download

No Python, no environment setup. Pick your installer on [Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases):

| Platform | Installer | Notes |
|------|--------|------|
| macOS (Apple Silicon, arm64) | `NOVAI-<version>-arm64.dmg` | Drag into Applications; runtime included |
| Windows (64-bit) | `NOVAI-Electron-Setup-<version>.exe` | Custom install directory, bundled runtime and auto-update |
| Linux (x86_64) | `NOVAI-<version>.AppImage` / `novai-desktop_<version>_amd64.deb` | AppImage runs without installing; the deb uses the system package manager |

**Windows** — run the installer, then launch NOVAI from the desktop icon; it opens directly as a native desktop window.

> **The Windows build installs for the current user only** — it defaults to your user directory and lets you pick any writable folder. The installer does not request administrator elevation, and later updates silently overwrite the same folder without touching your canvases or settings.

**macOS** — open the DMG, drag `NOVAI.app` into Applications, then launch it.

> **"Unidentified developer" or "damaged" on first launch is expected** — the installer is not signed with an Apple developer certificate. This is Gatekeeper, not a corrupted file. Right-click and choose Open, or allow it under System Settings → Privacy & Security; you can also run `sudo xattr -rd com.apple.quarantine /Applications/NOVAI.app` in Terminal.

**Linux** — make the AppImage executable and run it, or install the deb with your package manager and launch NOVAI from the application menu.

The full illustrated and video tutorial is in the [docs](https://www.novai.club/docs.html).

---

## Updates

**v2.0.43**

- **Built-in Canvas Agent overhaul** — unified onto Shotpad's native built-in engine (no external component downloads), adding 200% zoomed region inspection and hotspot diff checks, automatic stop-loss model switching, multi-step DAG orchestration, 4K/aspect inheritance, and idempotent 5xx/429 retries.
- **Full Timeline Editor upgrade** — full-screen, half-docked and quick-cut modes with macOS/Windows titlebar safe areas; adds 16 subtitle styles with bilingual translation, 9 styled text presets, 25 transitions, independent color grading track (47 presets, `.cube` 3D LUT, reference color transfer, HSL), AI soundtrack, local zero-credit stem separation and embedded editing agent.
- **Standalone Script Generator & multi-table batch upgrades** — script/character/manual entry with 3-stage storyboard editor, asset extraction, bilingual translation, one-click send to timeline, and batch image/video workflows; multi-table batch upgrades to 2K default with 4K/aspect/model pass-through and stable row identity.
- **New models & Shotpad unification** — adds FLUX 3.1, Hy-Image 3.5, Seedance 2.6 Flash, Midjourney V9, Bach 1.0 Pro, MAGI-2.5, H3-Highspeed and Muse 2.0; unified Shotpad CLI/MCP/installer naming, fixed toolbar with frosted tooltips, and readable Chinese pre-generation review messages.

**v2.0.41**

- **OpenAI Responses API & automatic fallback** — custom API providers now support /v1/responses with automatic fallback when /v1/chat/completions is disabled, plus a manual toggle in API Settings.
- **One-time portrait replacement agreement** — first-time portrait/character-consistency replacement prompts a one-time compliance confirmation; subsequent runs proceed without prompting.
- **Seedream 5.5 source ratio & face-swap edge fixes** — seedream-5-5 keeps original 4:5 ratio and 2K tier; fixed quoted canvas reference reversal, multi-part face+hairstyle phrasing, and trailing requirements after "keep everything else unchanged, but…".

**v2.0.40**

- **Unified Shotpad MCP naming** — server shotpad-canvas, tools shotpad_*; legacy config remains compatible with one-click migration in MCP Center.
- **Face-swap phrasing normalization** — custom-key mode also rewrites it into identity-preserving character prompts; the canvas reference-order prefix bug is fixed.
- **AI character menu & terms** — the AI character submenu now uses the ComboMenu transition layer; Terms updated December 25, 2026.

**v2.0.39**

- **Waffo checkout** — top-up switched to Waffo with WeChat Pay, Alipay, Visa, Mastercard, Apple Pay and Google Pay; updated Terms and 24-hour abuse reporting.
- **macOS upgrade & visual polish** — legacy NOVAI.app upgrades rename to Shotpad.app; tray icon, splash and wordmark optical sizing unified; dual-theme materials and micro-interactions refined.

**v2.0.38**

- **Shotpad rebrand** — new desktop icon, vector wordmark and light/dark V6 canvas loading animation; existing data, sessions and links stay compatible.
- **Canvas and timeline** — timeline dialog at 1280×800, one-click logo back to canvas list and flicker fix; colored-text split, seed-preserving video regeneration.

**v2.0.37**

- **Top-up page** — when the payment page fails to open or takes over 8 seconds, show a hint and let you copy the original checkout link into your browser; the button shows "Opening…" and repeated clicks are ignored.
- **Fixes** — late order results after leaving the top-up page no longer open the payment page or enter the waiting screen; double clicks no longer send duplicate requests.
- **Update & onboarding** — fix the standalone update window sometimes not showing; restore the first-run quick start guide; change the username placeholder to neutral wording.

**v2.0.37**

- **Seed Audio 1.5** — audio nodes now support text-to-audio, stem separation and video dubbing with reference audio, image or video; transparent per-minute pricing.
- **Top-up** — waiting time grows from 3 to 30 minutes without countdowns or red warnings; a timed-out payment can reopen the checkout page, and declined Alipay payments get guidance.
- **Top-up packs** — show a CNY reference price and accepted payment methods, load in parallel with skeletons, and no longer hard-code "most popular".
- **Fixes** — some unknown models in the diamond tier no longer report the HTTP 503 "no available price" error; new Creem customers no longer use internal usernames as their checkout full name.

**v2.0.35**

- **Unified smart canvas** — new, recent and shared copies all open in one smart canvas; the asset library can jump to a node and paste multiple assets in one go.
- **Audio node upgrade** — Suno advanced parameters, a duration slider and lyric modes; new Suno v6.1 / v6.1-wild and FlowMusic Lyria 4 versions.
- **New models** — Seedance 2.6 video; HappyWan Prime 4K / 4K HDR; Muse image / video renamed.

**v2.0.34**

- **Cloud collaboration** — invite friends or share a link into the same canvas to see live edits and cursors, with synced media.
- **Full-screen prompt editor**; **public templates** add ten Lookbook sets; Seedream 5.5 4K, HappyWan, Kling 4.5 Preview, PixVerse V7 and more.

Release notes, installers and checksums for every version are on [Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases).

---

## License

[PolyForm Noncommercial License 1.0.0](LICENSE)
