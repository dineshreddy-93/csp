@echo off
title DrainWatch Server
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Node.js is not installed on this computer.
  echo  1. Download the LTS version from https://nodejs.org
  echo  2. Install it ^(keep the default options^)
  echo  3. Double-click this file again
  echo.
  pause
  exit /b 1
)
cd /d "%~dp0backend"
echo.
echo  Starting DrainWatch... keep this window OPEN while you use the app.
echo  Your browser will open http://localhost:3000 in a moment.
echo.
start "" /b cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:3000"
node server.js
echo.
echo  The server stopped. Read any error message above.
pause
