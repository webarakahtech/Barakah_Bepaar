@echo off
setlocal
cd /d "%~dp0"

if not exist "dist\index.html" (
  echo [Barakah Bepaar] Bundled frontend missing. Building web\dist...
  call npm run build
  if errorlevel 1 (
    echo [Barakah Bepaar] Build failed.
    exit /b 1
  )
)

echo [Barakah Bepaar] Starting Electron desktop shell...
node electron\launch.cjs
endlocal
