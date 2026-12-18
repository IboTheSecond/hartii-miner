@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [Hartii Miner] Node.js 20+ is required. Download it from https://nodejs.org
  pause
  exit /b 1
)

set "CFG=%USERPROFILE%\.hartii-miner\config.json"
if not exist "%CFG%" (
  echo [Hartii Miner] First-run setup...
  node src\cli.mjs init
  if errorlevel 1 (
    pause
    exit /b 1
  )
)

echo.
echo [Hartii Miner] Running pre-flight doctor check...
node src\cli.mjs doctor
echo.
echo [Hartii Miner] Starting local pool (Ctrl+C to stop)...
echo Tip: once your ASIC shows accepted shares in DRY RUN, run:
echo   start-hartii-miner.bat --live
echo.
node src\cli.mjs start %*
pause
