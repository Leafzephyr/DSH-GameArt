# Youhui · a canvas plugin for 2D game artists (DeepSeek Harness)

<p align="center"><a href="./README.md">中文</a> | <strong>English</strong></p>

[![npm](https://img.shields.io/npm/v/@leafzephyr/dsh-youhui.svg)](https://www.npmjs.com/package/@leafzephyr/dsh-youhui)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An **infinite canvas** inside [DeepSeek Harness](https://deepseek.com): arrange art,
compare it, and keep the provenance of every image.

Not a standalone app — a DSH plugin.

> Full documentation is in Chinese ([README.md](./README.md)). This page covers setup and the basics.

## Install

```bash
dsh plugin add @leafzephyr/dsh-youhui
```

Or: **DSH → Plugins → Add plugin** → `@leafzephyr/dsh-youhui`.

Requirements: Python **≥ 3.10** and `pip install -r requirements.txt` (Pillow).

Restart DSH afterwards; a **游绘** tab appears in the right sidebar.

> Updating from 0.4.0 can fail at "停止并移除 0.4.0": 0.4.0 was a broken package, and
> a leftover manual row `dsh-youhui-plugin` in `~/.dsh/profiles/<profile>/cordis.patch.yml`
> makes the removal fail with `Cannot find package '@leafzephyr/dsh-youhui'`.
> Back up that file, delete the leftover row, then add `@leafzephyr/dsh-youhui` from
> the Plugins page. The GitHub repo is source only (for the `link:` dev install);
> install through npm. Data lives in `~/.dsh/youhui/` (changeable in Settings → 存储与备份).
>
> **Plugin page shows 异常 with `tool "youhui_recipes" is already registered`?** The same
> leftover `dsh-youhui-plugin` row is the cause: the bundle's row and the manual row mount
> the plugin twice, and newer DSH tool registries reject duplicate names. From 0.8.0 the
> plugin holds a "mount lease" (only one live entry registers tools/routes; the other still
> activates), so the error no longer appears. Still, back up and delete the leftover
> `dsh-youhui-plugin` row from the profile `cordis.patch.yml`, then reopen the Plugins page.

## What it does

| | |
| --- | --- |
| **Canvas** | Infinite pan/zoom, marquee select, group drag, undo/redo, grid snap and alignment guides |
| **Links** | Connect images to a generation card — link order is the order references are sent |
| **Generation card** | Prompt, model, ratio on the card; result lands next to it and links back |
| **Workbench node** | Heavier operations live here (e.g. splitting a character sheet into single figures) |
| **Asset library** | Every image in one place, reusable across projects, filter by category / verdict |
| **Archive** | Each image keeps its own record: origin, verdict, relations, destination |
| **Sheet splitting** | Cut a multi-character sheet into individual figures, unified size, bottom-aligned |
| **Plugin store** | Curated third-party tools (PhotoCraft for PSD, Concat for video). Official GitHub Releases download with SHA-256 check, one-click install / update, launch / close, configurable auto update checks. Binaries are not bundled |
| **Quick launch** | PSD card button / double-click opens PhotoCraft; the video card's 「🎬 Concat 剪辑」 button creates a Concat project with the clip on the timeline. A missing tool offers one-click install from the store |

## Quick start

1. Open 游绘 → **New project**
2. Toolbar `⤒ Import` to bring in a few reference images
3. **Double-click empty canvas** → pick **Generation card** — the node lands where you clicked
4. Drag the small dot on an image's right edge onto that card — that makes it a reference
5. Write a prompt on the card → **Generate** → the result appears to its right

Splitting a sheet: double-click empty canvas → **Split sheet** → connect a sheet → press the button.
It is pure geometry: no model call, no cost.

## Canvas gestures

| Action | Gesture |
| --- | --- |
| Marquee select | drag on empty space |
| Pan | space + drag, or middle-drag |
| Zoom | wheel |
| Move | drag |
| Duplicate | Alt + drag |
| Link | dot on the image's right edge → drop on a card |
| Inspect / group / clone | right-click |
| **Add a node** | **double-click empty space** |

## Privacy & security

**Nothing leaves your machine.** No telemetry, no analytics, no reporting. The only network calls besides your configured generation provider are to the official GitHub release pages when you open the plugin store, check for updates, or install a tool.

- Images stay in local `assets/` and `data/`
- API keys stay in local `config/settings.json` (excluded from git; the UI only shows a mask)
- Network is used when you press Generate (to the provider **you** configured) and by the plugin store for official GitHub release checks / downloads (auto checks can be turned off)

## License

**MIT** — use it for anything, including commercial work. The only requirement is that the
copyright notice stays in place when you redistribute it.

- ✅ Personal, team and commercial use — no permission needed
- ✅ Modify it; you do not have to publish your changes
- ✅ Assets you make with it are yours
- ❗ Keep the copyright notice when you redistribute
- ❌ Removing the author and shipping it as your own original work is plagiarism, not use

See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md) (Chinese explanation).

Artwork you put in `assets/` belongs to its respective authors and is not covered by this license.
