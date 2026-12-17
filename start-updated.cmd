@echo off
cd /d "%~dp0"
node scripts\update-and-start.mjs %*
rem ponytail: ^C in the child is enough; this window just reports the exit code.
echo.
echo [9router] launcher exited (errorlevel %errorlevel%).
pause
