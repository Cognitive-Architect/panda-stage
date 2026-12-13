@echo off
setlocal DisableDelayedExpansion
"%~dp0..\..\Panda Stage.exe" --panda-stage-cli -- %*
exit /b %errorlevel%
