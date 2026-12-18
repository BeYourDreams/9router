@echo off
cd /d "%~dp0"
rem Start the current local release first; the newest standalone build is
rem downloaded afterwards by a detached, console-free background process.
node scripts\update-and-start.mjs --background-update %*
rem ponytail: ^C in the child is enough; this window just reports the exit code.
echo.
echo [9router] launcher exited (errorlevel %errorlevel%).
pause
