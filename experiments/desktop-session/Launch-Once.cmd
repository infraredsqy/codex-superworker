@echo off
setlocal
set "mode=Arm"
if /I "%~1"=="check" set "mode=Check"
if /I "%~1"=="rehearse" set "mode=Rehearse"
if not "%~1"=="" if "%mode%"=="Arm" exit /b 2
"%ProgramFiles%\PowerShell\7\pwsh.exe" -NoLogo -NoProfile -File "%~dp0Start-DesktopLab.ps1" -Mode %mode%
if errorlevel 1 (
  echo Lab failed. If Codex is closed, use the original desktop Codex.lnk. Never launch a second copy.
  if "%mode%"=="Arm" pause
  exit /b 1
)
