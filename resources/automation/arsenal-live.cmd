@echo off
setlocal DisableDelayedExpansion
set "NODE_OPTIONS="
set "NODE_PATH="
set "ELECTRON_RUN_AS_NODE=1"
"%~dp0..\..\Panda Stage Arsenal.exe" "%~dp0panda-live.cjs" %*
exit /b %errorlevel%
