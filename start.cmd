@echo off
rem Double-click launcher for the production instance on 20128 (`npm start`).
rem It used to flash and vanish: `npm` on Windows resolves to npm.cmd, and a .cmd
rem invoked from a batch file transfers control instead of returning — so the
rem `pause` at the bottom was dead code and any error closed the window instantly.
rem `call` makes npm return here. `%~dp0` keeps Explorer's launch folder from
rem becoming the working directory (npm would then run in the wrong project).
cd /d "%~dp0"

rem ponytail: clean .next only when 20128 is free (prod owns .next/standalone). Upgrade: move prod to release dir.
node -e "const n=require('net');const s=n.connect({port:20128,host:'127.0.0.1'});s.on('connect',()=>{s.destroy();process.exit(10)});s.on('error',()=>process.exit(0));s.setTimeout(800,()=>{s.destroy();process.exit(0)})" >nul 2>nul
if errorlevel 10 (
  echo [9router] Port 20128 in use; skipping .next cleanup.
) else (
  if exist .next (
    echo [9router] Cleaning .next ...
    rmdir /s /q .next
  )
)

set "INITIAL_PASSWORD=123456" && call npm start
echo.
echo [9router] server exited (errorlevel %errorlevel%).
pause
