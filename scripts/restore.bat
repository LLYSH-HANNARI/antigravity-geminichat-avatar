@echo off
chcp 65001 >nul
title GeminiChat Avatar - 官方原版一键还原与卸载工具
cd /d "%~dp0.."

echo ============================================================
echo   [GeminiChat Avatar] Antigravity 2.0 一键卸载还原工具
echo ============================================================
echo.

set "PLUGIN_BIN=%USERPROFILE%\.gemini\config\plugins\antigravity-geminichat-avatar\bin\ag-geminichat-avatar.exe"
set "DEV_BIN=installer\target\release\ag-geminichat-avatar.exe"

if exist "%PLUGIN_BIN%" (
    "%PLUGIN_BIN%" uninstall
) else if exist "%DEV_BIN%" (
    "%DEV_BIN%" uninstall
) else (
    echo [错误] 未找到 ag-geminichat-avatar.exe，请先下载 Release 安装器或运行 install.bat 编译。
    pause
    exit /b 1
)

echo.
pause
