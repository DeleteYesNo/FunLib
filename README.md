# FunLib

Local media library for funscript-scripted videos, with a multi-axis desktop player and a phone remote. Runs as a single Node.js server on Windows; everything stays on your machine.

FunLib started as a fork of [EroDeck 0.2.0](https://gitlab.com/Archon-Dev/erodeck) by archon-dev (MIT). The server, player, remote and library tooling have since been rewritten or added on top of it; the original compiled library UI (`.next/`) is still bundled and credited under the original license. See `LICENSE`.

## What it does

- **Library** — scans your media folders, pairs videos with their funscripts (single- and multi-axis, author variants such as `X (Soft)`, modified axis suffixes such as `.suckManual`), keeps a SQLite index, generates thumbnails, reads `funlib.json` sidecars for author / tags / source (see `docs/library-layout.md`) and offers a fuzzy-match tool for scripts whose names do not match their video. Script variants of one video (`Work (Soft).funscript` beside `Work.funscript`) are grouped into one card and switched from the player; a variant inherits the axes it lacks from the main set. FunLib never moves or renames media files (the folder layout is owned by the downloader, FunPairDL); the one exception is deleting, which moves a work or a script set into `_trash/` where it can be restored or purged from the sidebar.
- **Player** (`/player/`) — video or script-only playback, multi-axis TCode output over Web Serial (OSR2 / SR6, including Bluetooth SPP), per-axis range / speed / offset / invert, play queue, playlists, history.
  - *Random multi-axis*: single-axis scripts borrow secondary axes synthesized from real multi-axis scripts, clocked to the original L0.
  - *Blank-fill*: idle gaps in L0 are filled with smooth generated motion (several motion motifs).
- **Phone remote** (`/player/remote.html`) — browse and filter the library, build queues, control playback and every axis, open / position / close the desktop player window, all from a phone on the same LAN.

## Requirements

- Windows 10/11, Node.js 20+ (tested on 24)
- ffmpeg on PATH for thumbnails (optional)
- A Chromium browser for the player (Web Serial)

## Run

```
npm install
start.bat            # or: node server.js
```

Open `http://localhost:3000`, add your media folders under Folders, and let the first scan run. Useful environment variables:

| Variable | Effect |
|---|---|
| `PORT=3150` | Listen on another port (default 3000, falls back to a free candidate) |
| `ERODECK_NO_TRAY=1` | No system tray icon, no auto-open browser |
| `ERODECK_NO_MAINTENANCE=1` | Skip the startup cleanup / scan / link-repair batch (also turns off folder auto-sync) |
| `ERODECK_AUTOSYNC=1` | Keep folder auto-sync on despite `ERODECK_NO_MAINTENANCE=1` |
| `ERODECK_DATA_DIR=<dir>` | Keep the library data (`erodeck.db`, `settings.json`, `folders.json`, `axis-styles.json`) in `<dir>` instead of `data/`; thumbnails go to `<dir>/thumbnails`. The original `/legacy` UI is off while set (its build always opens `data/`) |
| `ERODECK_THUMBNAILS_DIR=<dir>` | Put generated thumbnails somewhere else (`public/thumbnails/` stays readable as a fallback) |

For a test instance that must not touch the real library, copy the data first: `node tools/make-test-data.js <dir> [--media <test folder>]`, then start with `ERODECK_DATA_DIR=<dir>`.

## Layout

| Path | Role |
|---|---|
| `server.js` | HTTP + WebSocket server: media streaming, library DB, scan & funscript matching, sidecar metadata, thumbnails, remote relay, startup maintenance |
| `public/player/index.html` | Desktop player |
| `public/player/inject.js` | Tools sidebar injected into the library page |
| `public/player/remote.html`, `remote-bridge.js`, `remote-library.js` | Phone remote and its player-side bridge |
| `public/player/queue-builder.js` | Queue-building logic shared by sidebar and player |
| `launch-player.ps1` | Opens / positions / closes the player window on request from the phone |
| `tools/make-test-data.js` | Copies the library data for a test instance (`ERODECK_DATA_DIR`) |
| `tools/auto-tag.js` | Suggests missing type tags (hmv / pmv / fap-hero …) from titles with Claude (`suggest`, needs `ANTHROPIC_API_KEY`), applies a reviewed list (`apply`, only adds tags), `undo` |
| `.next/` | Compiled library UI inherited from EroDeck (no sources) |
| `DEVLOG.md` | Development log: decisions, pitfalls, what to read before touching things |

Personal data (`data/`, `public/thumbnails/`, `backup_*/`) is git-ignored.

## Security note

The server binds to all interfaces so a phone on the LAN can reach it, and the remote has no authentication. Use it only on a trusted network; do not expose the port to the internet.

## License

MIT. Original work Copyright 2025 archon-dev; modifications Copyright 2026 DeleteYesNo.
