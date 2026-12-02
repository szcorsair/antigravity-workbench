@echo off
setlocal
chcp 65001 >nul
set "SCRIPT_DIR=%~dp0"
if not exist "%SCRIPT_DIR%install-win.ps1" (
    echo [ERROR] install-win.ps1 not found in "%SCRIPT_DIR%".
    echo Please extract the full zip archive first, then run this script again.
    echo.
    pause
    exit /b 1
)

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%install-win.ps1" %*
set "RC=%ERRORLEVEL%"
echo.
if not "%RC%"=="0" (
    echo [FAILED] Installation exited with code %RC%.
)
pause
exit /b %RC%
