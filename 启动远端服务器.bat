@echo off
setlocal
chcp 65001 >nul
title Arcade Remote Server (Edge)
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 20.11+ from https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules\ws" if not exist "remote\node_modules\ws" (
  echo [INFO] Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
  )
)

if /I "%~1"=="--gui" (
  shift
  node "remote\setup.mjs" --role=edge --auto-start %1 %2 %3 %4
) else (
  node "remote\edge.mjs" %*
)

if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
