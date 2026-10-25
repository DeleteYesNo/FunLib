# FunLib

A local media library for funscript-scripted videos, with a multi-axis desktop player and a phone remote. It runs as one Node.js server on your Windows PC; nothing leaves your machine.

> ⚠️ **NSFW / personal project.** A hobby tool I built for my own library and share for others with the same need. No warranty; it may contain bugs.

FunLib started as a fork of [EroDeck 0.2.0](https://gitlab.com/Archon-Dev/erodeck) by archon-dev (MIT). The server, library page, player, phone remote and tools have since been rewritten or added; the original compiled UI is still reachable at `/legacy` (`.next/`, kept under its MIT license). It pairs with [FunPairDL](https://github.com/DeleteYesNo/FunPairDL), which downloads and lays out the library, but works with any folder of videos and funscripts.

---

## English

### Download & run (no installs needed)

1. Download `FunLib-<version>-windows-x64.zip` from [Releases](../../releases) and extract it to a folder you can write to (for example `Documents\FunLib`, not `Program Files`).
2. Double-click **`start.bat`**. The library opens in your browser at `http://localhost:3000`, and FunLib sits in the system tray.
3. Open **Tools → Folders**, add your media folders, and let the first scan run. Thumbnails are generated in the background.

The zip carries its own Node.js (`node\`) and ffmpeg (`ffmpeg\`, for thumbnails). Your library lives in `data\` and `public\thumbnails\` inside that folder, so to **update**, extract the newer zip over the old folder: the library, settings and thumbnails are kept. The first time FunLib starts, Windows may ask whether Node.js may use the network: allow private networks, which the phone remote needs.

### What it does

- **Library** (`/`) — scans your folders and pairs videos with their funscripts: single- and multi-axis sets, modified axis suffixes such as `.suckManual`, script variants such as `Work (Soft).funscript` grouped into one card. Keeps a SQLite index, generates thumbnails, and follows the folders as files appear or change (auto-sync). Search, sort, tag include / exclude filters, title exclusion, favorites, history, and a trash for works or single script sets (restore or purge from the sidebar). Reads the `funlib.json` sidecars FunPairDL writes (author, forum topic, tags, variants, paid / store links shown under 🛒); without one, the author comes from a `(Author) Title` name. FunLib never moves or renames your files; only deleting moves them into `_trash/`.
- **Player** (`/player/`) — video or script-only playback with multi-axis TCode output over Web Serial (OSR2 / SR6, including Bluetooth SPP), per-axis range / offset / invert, intensity and playback speed, play queue, playlists, history, favorites. Shuffle / Play All follow the library's current filters.
  - *Random multi-axis*: single-axis scripts borrow secondary axes synthesized from real multi-axis scripts in your library, clocked to the original stroke.
  - *Blank-fill*: idle gaps in the main axis are filled with smooth generated motion.
- **Phone remote** (`/player/remote.html`) — on a phone on the same Wi-Fi: browse and filter the library, build queues, control playback and every axis, and open / place / close the player window on the PC. The player shows the link and a QR code.

A Chromium-based browser (Edge, Chrome, Brave) is needed for the player, since Web Serial is Chromium-only.

### Optional tools

| Tool | What it does |
|---|---|
| `tools/backup-scripts.js --to <folder>` | Copies every work's scripts and `funlib.json`, the library database and settings (videos are not copied) |
| `tools/auto-tag.js` | Suggests missing type tags (hmv / pmv / fap-hero …) from titles with Claude (`suggest`, needs `ANTHROPIC_API_KEY`), applies a reviewed list (`apply`, only adds tags), `undo` |
| `tools/cloud-tier.js` | Moves whole works to an rclone-mounted cloud drive and back (advanced; see the comments at the top of the file) |
| `tools/make-test-data.js <dir>` | Copies the library data for a test instance (`ERODECK_DATA_DIR`) |

Run them with `node\node.exe tools\<tool>.js` from the FunLib folder.

### Run from source

Requires Node.js 24 and, for thumbnails, ffmpeg on `PATH` (or an unzipped build under `Program Files`).

```
npm install
start.bat            # or: node server.js
```

| Variable | Effect |
|---|---|
| `PORT=3150` | Listen on another port (default 3000, falls back to a free candidate) |
| `ERODECK_NO_TRAY=1` | No system tray icon, no auto-open browser |
| `ERODECK_NO_MAINTENANCE=1` | Skip the startup cleanup / scan / link-repair batch (also turns off folder auto-sync) |
| `ERODECK_AUTOSYNC=1` | Keep folder auto-sync on despite `ERODECK_NO_MAINTENANCE=1` |
| `ERODECK_DATA_DIR=<dir>` | Keep the library data (`erodeck.db`, `settings.json`, `folders.json`, `axis-styles.json`) in `<dir>` instead of `data/`; thumbnails go to `<dir>/thumbnails`. `/legacy` is off while set (its build always opens `data/`) |
| `ERODECK_THUMBNAILS_DIR=<dir>` | Put generated thumbnails somewhere else (`public/thumbnails/` stays readable as a fallback) |
| `ERODECK_FFMPEG=<path>` | Use this `ffmpeg.exe` |

`packaging/build.ps1` builds the release zip; pushing a `v*` tag makes GitHub Actions build it and attach it to the release.

| Path | Role |
|---|---|
| `server.js` | HTTP + WebSocket server: media streaming, library database, scan and funscript matching, sidecars, auto-sync, thumbnails, remote relay, startup maintenance |
| `public/library/` | Library page |
| `public/player/index.html` | Desktop player |
| `public/player/inject.js` | Tools sidebar (folders, history, trash, queue) on the library page |
| `public/player/remote.html`, `remote-bridge.js`, `remote-library.js` | Phone remote and its player-side bridge |
| `public/player/queue-builder.js`, `axis-style.js` | Queue building and the Random multi-axis style table |
| `launch-player.ps1` | Opens / places / closes the player window on request from the phone |
| `docs/library-layout.md` | Folder layout and `funlib.json` contract shared with FunPairDL |
| `.next/` | EroDeck's compiled UI, served at `/legacy` |

### Security note

The server listens on all network interfaces so a phone on your LAN can reach it, and the remote has no password. Use it only on a network you trust, and never forward its port to the internet.

### License

MIT. Original work Copyright 2025 archon-dev; modifications Copyright 2026 DeleteYesNo. See `LICENSE`. The release zip also contains Node.js (MIT, `node\LICENSE`) and an unmodified ffmpeg build by Gyan Doshi (GPL v3, `ffmpeg\LICENSE`; sources: https://ffmpeg.org, build details in `ffmpeg\README.txt`).

---

## 中文

### 下載與執行（不需要安裝任何東西）

1. 從 [Releases](../../releases) 下載 `FunLib-<版本>-windows-x64.zip`，解壓到你有寫入權限的資料夾（例如 `文件\FunLib`，不要放 `Program Files`）。
2. 雙擊 **`start.bat`**。瀏覽器會開啟 `http://localhost:3000` 的媒體庫，FunLib 常駐在系統匣。
3. 打開 **Tools → Folders** 加入你的媒體資料夾，等第一次掃描跑完；縮圖會在背景產生。

zip 內附 Node.js（`node\`）與 ffmpeg（`ffmpeg\`，產生縮圖用）。媒體庫資料存在該資料夾內的 `data\` 與 `public\thumbnails\`，所以**更新**時把新版 zip 解壓覆蓋到舊資料夾即可，媒體庫、設定與縮圖都會保留。第一次啟動時，Windows 可能會詢問是否允許 Node.js 使用網路，請允許「私人網路」，手機遙控需要它。

### 功能

- **媒體庫**（`/`）：掃描資料夾，把影片和 funscript 配對，包括單軸與多軸、`.suckManual` 這類軸修飾詞，以及 `作品 (Soft).funscript` 這種變體（同一作品合成一張卡片）。用 SQLite 建索引、產生縮圖，資料夾有新檔或變動時自動同步。支援搜尋、排序、標籤包含／排除、排除標題關鍵字、收藏、播放紀錄，以及作品或單套腳本的垃圾桶（可從側欄復原或清空）。會讀 FunPairDL 寫的 `funlib.json`，取得作者、論壇帖子、標籤、變體，以及顯示在 🛒 下的付費／商店連結；沒有這個檔時，作者取自 `(作者) 標題` 的檔名。FunLib 不會搬移或改名你的檔案，只有刪除時會把檔案移進 `_trash/`。
- **播放器**（`/player/`）：播放影片或只播腳本，經 Web Serial 輸出多軸 TCode（OSR2／SR6，含藍牙 SPP）。可調各軸範圍、偏移、反轉，以及強度與播放速度。有播放佇列、播放清單、紀錄和收藏；Shuffle／Play All 會套用媒體庫目前的篩選。
  - *Random multi-axis*：單軸腳本向媒體庫裡真正的多軸腳本借用合成的副軸，並對齊原本的節奏。
  - *Blank-fill*：主軸空白的段落用平滑的生成動作補上。
- **手機遙控**（`/player/remote.html`）：手機和電腦連同一個 Wi-Fi 時，可以在手機上瀏覽和篩選媒體庫、建立佇列、控制播放與每一軸，也能開啟、擺放、關閉電腦上的播放器視窗。播放器上會顯示連結和 QR code。

播放器需要 Chromium 系的瀏覽器（Edge、Chrome、Brave），因為只有它們支援 Web Serial。

### 選用工具

| 工具 | 用途 |
|---|---|
| `tools/backup-scripts.js --to <資料夾>` | 備份每個作品的腳本和 `funlib.json`，以及媒體庫資料庫和設定（不含影片） |
| `tools/auto-tag.js` | 用 Claude 依標題建議缺少的類型標籤（`suggest`，需要 `ANTHROPIC_API_KEY`）；套用審閱過的清單（`apply`，只會新增）；`undo` 還原 |
| `tools/cloud-tier.js` | 把整個作品搬到 rclone 掛載的雲端硬碟，或搬回來（進階功能，說明在檔案開頭的註解） |
| `tools/make-test-data.js <資料夾>` | 複製一份媒體庫資料給測試用的副本使用（`ERODECK_DATA_DIR`） |

在 FunLib 資料夾裡用 `node\node.exe tools\<工具>.js` 執行。

### 從原始碼執行

需要 Node.js 24；要產生縮圖，還需要 `PATH` 上有 ffmpeg（或解壓在 `Program Files` 下）。

```
npm install
start.bat            # 或：node server.js
```

可用的環境變數、檔案分工與打包方式見上方英文段落。

### 安全提醒

伺服器會監聽所有網路介面，這樣區網內的手機才連得到；手機遙控沒有密碼。只在你信任的網路使用，也不要把它的埠轉發到網際網路。

### 授權

MIT。原作 Copyright 2025 archon-dev；修改部分 Copyright 2026 DeleteYesNo，詳見 `LICENSE`。發行版 zip 另含 Node.js（MIT，`node\LICENSE`）與 Gyan Doshi 編譯、未經修改的 ffmpeg（GPL v3，`ffmpeg\LICENSE`；原始碼見 https://ffmpeg.org，編譯細節見 `ffmpeg\README.txt`）。
