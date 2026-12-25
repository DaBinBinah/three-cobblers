@echo off
rem Windows double-click this file to open the console
chcp 65001 >nul
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js 20+ is required: https://nodejs.org
  pause
  exit /b 1
)
node "%~dp0scripts\node-bootstrap.cjs" "%~dp0scripts\cli-bridge-cli.mjs" %*
if errorlevel 1 pause
