@echo off
cd /d "%~dp0"
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v "9Router" /t REG_SZ /d "\"%~dp09router.exe\" --no-browser" /f >nul
if %errorlevel%==0 (echo [9router] Autostart enabled.) else (echo [9router] Failed to enable autostart.)
pause
