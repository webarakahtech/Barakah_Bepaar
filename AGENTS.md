# Barakah Bepaar — Project Conventions & Policies

## Semantic Versioning Policy (Single Source of Truth)
Every release or code change must keep the version string identical across these three files:
1. `web/src/lib/version.ts` (`APP_VERSION`)
2. `web/package.json` (`"version"`)
3. `web/package.desktop.json` (`"version"`)

Follow clean `MAJOR.MINOR.PATCH` rules:
- **MAJOR (`X.0.0`)**: Drastic architectural overhauls or breaking changes.
- **MINOR (`1.X.0`)**: New features or core functionality updates (e.g., GST reporting, Auto-Updater).
- **PATCH (`1.0.X`)**: Bug fixes, small UI tweaks, or maintenance updates.

Never append build metadata or timestamps to UI version strings—only render clean `vX.Y.Z` (`APP_VERSION_TAG`).
Run `npm run build` inside `web/` (`verify-version-sync.mjs && verify-keyboard-nav.mjs && tsc && vite build`) before pushing to `main`.

## POS Keyboard Navigation Lock
Do not alter `data-nav-order` bindings or `handleGlobalSpatialKeyboardNav` in `web/src/components/PosBillingScreen.tsx` / `web/src/components/MdiShell.tsx`. Always confirm `npm run verify:nav` passes (8/8 checks).

## Auth & Database Rules
- Never ship hardcoded credentials or pre-filled login hints in `LoginScreen.tsx`.
- Keep changes backward-compatible with existing Hostinger MySQL tables (`app_settings` / JSON metadata) without requiring manual phpMyAdmin steps unless explicitly requested.
