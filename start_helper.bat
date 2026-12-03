@echo off
rem UnipusAI-Helper 一键启动
rem 关键：清除代理环境变量，避免本地 WebDriver 通信被代理劫持（unhandled request）
set HTTP_PROXY=
set HTTPS_PROXY=
set http_proxy=
set https_proxy=
set ALL_PROXY=
set all_proxy=
cd /d %~dp0
.venv\Scripts\python.exe UnipusAI_Helper.py
pause
