@echo off
chcp 65001 >nul
title UnipusAI-Helper 本地免费 TTS 服务
cd /d "%~dp0"
py "%~dp0local_tts_server.py"
if errorlevel 1 (
  echo.
  echo [提示] 尝试使用 python 启动...
  python "%~dp0local_tts_server.py"
)
pause
