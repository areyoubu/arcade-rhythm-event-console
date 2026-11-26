@echo off
setlocal
chcp 65001 >nul
title Arcade Event Console - Local
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 20.11+ from https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [INFO] Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
  )
)

node "tools\start-local.mjs" %*
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
