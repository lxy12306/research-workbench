@echo off
if exist "%~dp0runtime\node.exe" (
  "%~dp0runtime\node.exe" "%~dp0desktop-launcher.mjs"
) else (
  node.exe "%~dp0desktop-launcher.mjs"
)
if errorlevel 1 pause
