@echo off
setlocal
taskkill /IM breeze-server.exe /F >nul 2>&1
if errorlevel 1 (
    echo [WhaleLife] Breeze TTS is not running. Nothing to stop.
) else (
    echo [WhaleLife] Breeze TTS stopped. GPU memory released.
)
echo.
echo TTS will auto-start again when you use it (or click "Test Connection" in voice settings).
echo Press any key to close this window.
pause >nul