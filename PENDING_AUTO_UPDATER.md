# Pending Task: Desktop Auto-Updation (`electron-updater`)

**Status:** PENDING (Deferred by user until core application structure is ~90% finalized)

## Why Deferred
During active feature development and frequent test builds, running background `electron-updater` checks and retaining bundled updater state/memory in every desktop build is unnecessary overhead. Once the application structure and features are finalized, enable automatic desktop updates using the steps below.

---

## Implementation Checklist (When Ready)

1. **Install `electron-updater`:**
   - Run `npm install electron-updater` inside `web/`.
   - Add `"electron-updater"` to `"dependencies"` inside `web/package.desktop.json`.

2. **Configure Release Publishing (`web/electron-builder.json`):**
   - Add `"publish"` targeting **GitHub Releases** (`provider: "github"`, `owner: "webarakahtech"`, `repo: "Barakah_Bepaar"`) or a custom **Hostinger** updates directory (`provider: "generic"`, `url: "https://.../updates/"`).
   - Build Windows installers with `npm run dist:win` to generate `latest.yml`, `.exe`, and `.blockmap`.

3. **Main Process (`web/electron/main.cjs`):**
   - When `app.isPackaged` is true, require `{ autoUpdater } = require('electron-updater')`, enable `autoDownload = true` and `autoInstallOnAppQuit = true`, and call `autoUpdater.checkForUpdatesAndNotify()` on startup.
   - Forward status/download progress events (`barakah:update-status`) and expose `barakah:check-updates` + `barakah:install-update` IPC handlers.

4. **Preload & Settings UI (`web/electron/preload.cjs`, `web/src/components/SettingsModal.tsx`, `web/src/types/index.ts`):**
   - Expose `checkForUpdates()`, `installUpdateNow()`, and `getUpdateStatus()` via `contextBridge` (`window.electronApp`).
   - Show an **Auto-Update** status row with **Check Updates** / **Restart & Install** buttons in `SettingsModal.tsx` when `window.isElectron` is true.

---

## Already Completed (Keep Intact)
- Single-source Semantic Versioning (`MAJOR.MINOR.PATCH`) across `web/src/lib/version.ts`, `web/package.json`, and `web/package.desktop.json`.
- Pre-build guard `web/scripts/verify-version-sync.mjs` wired into `npm run build` and GitHub Actions CI.
- Versioning rules documented in `AGENTS.md`.
