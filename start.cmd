@echo off
rem Double-click launcher for the production instance on 20128 (`npm start`).
rem It used to flash and vanish: `npm` on Windows resolves to npm.cmd, and a .cmd
rem invoked from a batch file transfers control instead of returning — so the
rem `pause` at the bottom was dead code and any error closed the window instantly.
rem `call` makes npm return here. `%~dp0` keeps Explorer's launch folder from
rem becoming the working directory (npm would then run in the wrong project).
cd /d "%~dp0"

rem Optional: override auto build caps when npm start triggers a rebuild.
rem set "NINEROUTER_BUILD_HEAP_MB=4096"
rem set "NINEROUTER_BUILD_JOBS=4"

set "INITIAL_PASSWORD=123456" && call npm start
echo.
echo [9router] server exited (errorlevel %errorlevel%).
pause
