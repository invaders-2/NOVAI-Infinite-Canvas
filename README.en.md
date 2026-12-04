<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="static/images/logo_light_512.png">
  <img src="static/images/logo_512.png" width="92" alt="NOVAI" />
</picture>

<h1>NOVAI · Infinite Canvas AI Creation Platform</h1>

<p>Generate images and video on an infinite canvas, wire up workflows with nodes, and let the canvas agent plan and act on its own.</p>

<a href="https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases"><img src="static/images/badges/release.svg" alt="release: v2.0.18" /></a> <img src="static/images/badges/platform.svg" alt="platform: Windows | macOS" /> <img src="static/images/badges/readme.svg" alt="README: 中文 | English" />

<p><a href="https://invaders-2.github.io/NOVAI-Infinite-Canvas/">Website</a> · <a href="https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases">Download</a> · <a href="https://invaders-2.github.io/NOVAI-Infinite-Canvas/docs.html">Docs</a></p>

<p><a href="README.md">简体中文</a> · <strong>English</strong></p>

</div>

**NOVAI 2.0** folds generation, editing, batch production and asset management into a single infinite canvas: nodes are the workflow, the agent is the operator, and models swap on demand.

---

## Screenshots

| Home | Smart Canvas |
|:---:|:---:|
| <img src="static/images/screenshots/home.png" width="440" alt="Home" /> | <img src="static/images/screenshots/canvas.png" width="440" alt="Smart Canvas" /> |
| Default model, recent canvases and templates | Node-based workflows |

| Canvas Agent | Model Menu |
|:---:|:---:|
| <img src="static/images/screenshots/agent.png" width="440" alt="Canvas Agent" /> | <img src="static/images/screenshots/models.png" width="440" alt="Model Menu" /> |
| One sentence in, live execution and result review | Model list with the effort slider |

| Image Studio |
|:---:|
| <img src="static/images/screenshots/studio.png" width="900" alt="Image Studio" /> |
| Inspect each image, locate it on the canvas, regenerate |

| Settings | Dark Theme |
|:---:|:---:|
| <img src="static/images/screenshots/settings.png" width="440" alt="Settings" /> | <img src="static/images/screenshots/dark.png" width="440" alt="Dark Theme" /> |
| General, appearance, memory and API settings | The same frosted glass in dark theme |

---

## Introduction

NOVAI is a workbench that puts AI generation onto one infinite canvas. Images, videos, text and groups are all nodes: drag them, resize them, connect them. Generations land on the canvas as nodes, and upstream results flow straight downstream. Posters, batch image runs, storyboards and clip edits all happen on the same canvas.

In 2.0 the canvas assistant is a real acting agent. State a goal and it plans across multiple turns, hands you a plan card, waits for confirmation, then creates nodes, wires them, runs generations and checks tasks on its own — every step visible on the canvas, and the whole run can be rolled back. Image and web-search results open in an image-studio layout for per-image review, problem locating and regeneration.

The desktop build wraps everything in Electron with its own Chromium for Windows and macOS. A Photoshop panel, a Chrome extension and LAN friends keep creation, capture and collaboration on one line.

---

## Highlights

### Canvas & Nodes

- **Infinite canvas** — images, videos, text and groups are all nodes; zoom and pan without limits, and stop shuttling files between tools.
- **Node workflows** — chain image, video and LLM nodes into a pipeline where upstream results feed downstream, so a repetitive multi-step job is configured once and reused.
- **Results land on canvas, @ brings them back** — generations become nodes automatically; type @ in the input (an inline chip in 2.0, and you can drag nodes, groups or stacks straight into the input) to use any node as reference material.
- **Template library** — portraits, e-commerce sets, multi-angle shots, posters, storyboards, try-on, white background and social covers, applied in one click.
- **Table-driven batch production** — one table drives batch image or video generation with per-row assets, prompts and real progress, stoppable at any time, with a single result node per batch.
- **Storyboards and editing timeline** — split a reference video into a storyboard by segment length and generate row by row; arrange clips on the editing timeline and export.

### Canvas Agent

- **Real multi-turn planning** — state a goal and the model plans and executes (create nodes, connect them, run generations, check tasks); plan mode shows a plan card and the impact of the change before anything runs.
- **Image studio and result review** — generations and web-search results open in a studio layout where you inspect each image, locate it on the canvas and regenerate it; references can be filtered by source and multi-selected into the canvas.
- **One-click regeneration** — when review finds problems, a single prompt asks whether to regenerate, and every problematic image can be redone at once.
- **Send queue** — up to five instructions can wait while the assistant is busy; edit them or move one to the front.
- **Seven web image sources** — Huaban, Duitang, Bing, 360, Bing International, Pinterest and ArtStation, with system-proxy support.
- **Skills, memory and rollback** — browse and import built-in skills, keep preferences across sessions in the memory library, and roll back any run as a whole.

### Models & Generation

- **Multiple protocols** — OpenAI-compatible endpoints (including the APIMart async protocol), native Gemini, and Jimeng / GPT / Antigravity CLIs; add a provider and its key under API Settings.
- **Effort and quality sliders** — the home page, canvas agent and node parameters share one "faster ↔ stronger" slider with recommended stops and a one-click reset; quality uses the same control.
- **Only configured providers are shown** — providers without a key never appear in generation nodes and are never treated as the default.
- **Consistent size and tier rules** — image ratios, resolutions and video durations are narrowed to what the upstream model supports, so you do not submit parameters that are bound to fail.

### Editing & Local Tools

- **Matting** — green-screen matting through the image API by default; high-quality matting runs local RMBG-2.0 inference with edge refinement (about 349MB on first use).
- **HD upscale** — local Real-ESRGAN upscales to 2K / 4K, falling back to high-quality scaling when the image is already close to the target (about 50MB on first use).
- **Face blur** — local YuNet detection blurs every face in a video in one click.
- **Color and lossless editing** — light, color, curves, detail and effects with a draggable before/after split; lossless editing changes color and local effects without regenerating.

### Desktop & Extensions

- **Electron desktop app** — bundled Chromium for Windows and macOS, sharing its data directory with the web build and supporting automatic updates.
- **Photoshop panel** — a material connector between canvas assets and Photoshop documents.
- **Chrome extension** — import local assets and send web images to the canvas in one click.
- **LAN friends and chat** — six-character friend codes with UDP discovery; exchange text and canvases, with new-message reminders.

---

## Download

No Python, no environment setup. Pick your installer on [Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases):

| Platform | Installer | Notes |
|------|--------|------|
| Windows | `NOVAI-Setup-<version>.exe` | Classic installer, small download |
| Windows | `NOVAI-Electron-Setup-<version>.exe` | Electron build with a bundled Chromium, custom install directory and auto-update |
| macOS | `NOVAI-Setup-<version>.dmg` | Classic installer, drag into Applications |
| macOS | `NOVAI-<version>-arm64.dmg` | Electron build with a bundled Chromium and auto-update |

**Windows** — run the installer, then launch NOVAI from the desktop; the local interface opens in your browser.

> **The Windows Electron build installs for the current user only** — it defaults to your user directory and lets you pick any writable folder. The installer does not request administrator elevation, and later updates silently overwrite the same folder without touching your canvases or settings.

**macOS** — open the DMG, drag `NOVAI.app` into Applications, then launch it.

> **"Unidentified developer" or "damaged" on first launch is expected** — the installer is not signed with an Apple developer certificate. This is Gatekeeper, not a corrupted file. Right-click and choose Open, or allow it under System Settings → Privacy & Security.

---

## Updates

Release notes, installers and checksums for every version are on [Releases](https://github.com/invaders-2/NOVAI-Infinite-Canvas/releases).

---

## License

[PolyForm Noncommercial License 1.0.0](LICENSE)
