@echo off
chcp 65001 >nul
title GeminiChat Avatar - 开发者本地热加载一键安装工具
cd /d "%~dp0.."

echo ============================================================
echo   [GeminiChat Avatar] 开发者本地热加载一键安装工具 (v2.0.0)
echo ============================================================
echo.

where node >nul 2>nul
if %errorlevel% equ 0 (
    node "%~dp0package-runtime.mjs"
) else if exist "%APPDATA%\Antigravity\bin\agy-node.cmd" (
    call "%APPDATA%\Antigravity\bin\agy-node.cmd" "%~dp0package-runtime.mjs"
) else (
    echo [错误] 未检测到 Node.js 环境，无法打包 runtime。
    pause
    exit /b 1
)
if %errorlevel% neq 0 (
    echo [错误] 运行时打包失败。
    pause
    exit /b 1
)

if not exist "installer\target\release\ag-geminichat-avatar.exe" (
    echo [编译] 未检测到 Release 二进制，正在执行 cargo build --release ...
    cargo build --release --manifest-path "installer\Cargo.toml"
    if %errorlevel% neq 0 (
        echo [错误] Rust 编译失败，请确认已安装 Rust 与 MSVC 构建工具。
        pause
        exit /b 1
    )
)

echo.
"installer\target\release\ag-geminichat-avatar.exe" install --dev "%CD%"
echo.
pause
