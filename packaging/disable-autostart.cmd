@echo off
cd /d "%~dp0"
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v "9Router" /f >nul 2>nul
if %errorlevel%==0 (echo [9router] Autostart disabled.) else (echo [9router] Autostart was not enabled.)
pause
