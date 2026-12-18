@echo off
cd /d "%~dp0"
rem Start the current local release first; download the newest standalone build later in the background via direct GitHub URL.
node scripts\update-and-start.mjs --background-update --direct %*
rem ponytail: ^C in the child is enough; this window just reports the exit code.
echo.
echo [9router] launcher exited (errorlevel %errorlevel%).
pause
