@echo off
setlocal EnableDelayedExpansion

rem ============================================================
rem 9router Windows Launcher (standalone, double-click to run)
rem - No project dependency: downloads CI-built standalone release
rem - Mirror acceleration for China: gh-proxy.com -> ghproxy.net -> github.com
rem - Verifies SHA256, extracts, runs on port 20128
rem ============================================================

title 9router Launcher
cd /d "%~dp0"

set REPO=BeYourDreams/9router
set PORT=20128
set RELEASES_DIR=%~dp0.releases
set GH_API=https://api.github.com/repos/%REPO%/releases/latest
set MIRRORS=("https://gh-proxy.com/https://github.com/" "https://ghproxy.net/https://github.com/" "https://github.com/")

rem Check if port 20128 is already in use
powershell -NoProfile -Command ^
  "try { $tcp = New-Object Net.Sockets.TcpClient; $tcp.Connect('127.0.0.1', 20128); $tcp.Close(); exit 1 } catch { exit 0 }" >nul 2>&1
if %errorlevel% equ 1 (
    echo [9router] Port %PORT% is already serving. Existing instance untouched.
    echo.
    pause
    exit /b 0
)

rem ---- Fetch latest release tag from GitHub API ----
echo [9router] Checking for latest release...
set LATEST_TAG=
for /f "delims=" %%a in ('powershell -NoProfile -Command ^
  "$r = try { irm -Headers @{Accept='application/vnd.github+json'} '%GH_API%' } catch { exit 1 }; if ($r.tag_name) { $r.tag_name } else { exit 1 }"') do set "LATEST_TAG=%%a"

if not defined LATEST_TAG (
    echo [9router] Failed to fetch latest release tag. Checking for local release...
    goto :CHECK_LOCAL
)

echo [9router] Latest release: %LATEST_TAG%

rem ---- Check if we already have this release locally ----
set LOCAL_TAG_FILE=%RELEASES_DIR%\.current
set LOCAL_RELEASE_DIR=
if exist "%LOCAL_TAG_FILE%" (
    for /f "delims=" %%a in ('type "%LOCAL_TAG_FILE%"') do set "LOCAL_TAG=%%a"
    set LOCAL_TAG=!LOCAL_TAG:/=_!
    set LOCAL_TAG=!LOCAL_TAG:\=_!
    if exist "%RELEASES_DIR%\!LOCAL_TAG!\custom-server.js" (
        set LOCAL_RELEASE_DIR=%RELEASES_DIR%\!LOCAL_TAG!
        echo [9router] Local release found: !LOCAL_TAG!
        if "!LOCAL_TAG!"=="%LATEST_TAG%" (
            echo [9router] Already up to date. Starting local release...
            goto :START_SERVER
        )
    )
)

rem ---- Download and verify release artifact ----
echo [9router] Downloading %LATEST_TAG%...
set ASSET_NAME=9router-standalone-%LATEST_TAG%.tar.gz

rem Try each mirror
set DOWNLOAD_OK=0
for %%M in (%MIRRORS%) do (
    if !DOWNLOAD_OK! equ 0 (
        set BASE=%%M%REPO%/releases/download/%LATEST_TAG%
        set ASSET_URL=!BASE!/%ASSET_NAME%
        set CHECKSUM_URL=!BASE!/%ASSET_NAME%.sha256
        
        echo [9router] Trying mirror: %%M
        
        rem Download asset and checksum
        powershell -NoProfile -Command ^
          "try { irm '!ASSET_URL!' -OutFile '%TEMP%\!ASSET_NAME!' } catch { exit 1 }" >nul 2>&1
        if errorlevel 1 (
            echo [9router]   Asset download failed.
            continue
        )
        
        powershell -NoProfile -Command ^
          "try { irm '!CHECKSUM_URL!' -OutFile '%TEMP%\!ASSET_NAME!.sha256' } catch { exit 1 }" >nul 2>&1
        if errorlevel 1 (
            echo [9router]   Checksum download failed.
            continue
        )
        
        rem Verify SHA256
        powershell -NoProfile -Command ^
          "$expected = (gc '%TEMP%\!ASSET_NAME!.sha256' -Raw).Trim().Split()[0].ToLower(); ^
           $actual = (Get-FileHash -Algorithm SHA256 '%TEMP%\!ASSET_NAME!').Hash.ToLower(); ^
           if ($expected -ne $actual) { Write-Error 'SHA256 mismatch'; exit 1 }" >nul 2>&1
        if errorlevel 1 (
            echo [9router]   SHA256 verification failed.
            del /q "%TEMP%\!ASSET_NAME!" "%TEMP%\!ASSET_NAME!.sha256" 2>nul
            continue
        )
        
        echo [9router]   Download verified.
        set DOWNLOAD_OK=1
    )
)

if %DOWNLOAD_OK% equ 0 (
    echo [9router] All mirrors failed. Checking for local fallback...
    goto :CHECK_LOCAL
)

rem ---- Extract artifact ----
set RELEASE_DIR=%RELEASES_DIR%\%LATEST_TAG:/=_%
set RELEASE_DIR=%RELEASE_DIR:\=_%
if exist "%RELEASE_DIR%" rmdir /s /q "%RELEASE_DIR%"
mkdir "%RELEASE_DIR%" 2>nul

echo [9router] Extracting...
tar -xzf "%TEMP%\!ASSET_NAME!" -C "%RELEASE_DIR%" 2>nul
if errorlevel 1 (
    echo [9router] Extraction failed (tar not available?). Trying PowerShell...
    powershell -NoProfile -Command ^
      "Expand-Archive -Path '%TEMP%\!ASSET_NAME!' -DestinationPath '%RELEASE_DIR%' -Force" 2>nul
    if errorlevel 1 (
        echo [9router] Extraction failed.
        del /q "%TEMP%\!ASSET_NAME!" "%TEMP%\!ASSET_NAME!.sha256" 2>nul
        goto :CHECK_LOCAL
    )
)

del /q "%TEMP%\!ASSET_NAME!" "%TEMP%\!ASSET_NAME!.sha256" 2>nul

if not exist "%RELEASE_DIR%\custom-server.js" (
    echo [9router] Invalid artifact: custom-server.js not found.
    rmdir /s /q "%RELEASE_DIR%" 2>nul
    goto :CHECK_LOCAL
)

rem Materialize symlinks (Windows tar extracts them as reparse points)
echo [9router] Materializing module aliases...
powershell -NoProfile -Command ^
  "$dir = '%RELEASE_DIR%\.next\node_modules'; ^
   if (Test-Path $dir) { ^
     gci -Recurse -Directory $dir | ? { $_.Name -like '@*' } | %% { ^
       gci -File $_ | ? { $_.LinkType -eq 'SymbolicLink' } | %% { ^
         $target = Resolve-Path $_.Target; ^
         if (Test-Path $target) { ri $_.FullName -Force; cp -Recurse $target $_.FullName } ^
       } ^
     } ^
   }" 2>nul

rem Update .current marker
echo %LATEST_TAG% > "%LOCAL_TAG_FILE%"
set LOCAL_RELEASE_DIR=%RELEASE_DIR%

:START_SERVER
echo [9router] Starting http://localhost:%PORT% from %LOCAL_RELEASE_DIR%
echo.

rem Start the server
cd /d "%LOCAL_RELEASE_DIR%"
set NODE_ENV=production
set NEXT_TELEMETRY_DISABLED=1
rem Bind all interfaces (* / 0.0.0.0) so LAN peers can reach the dashboard.
rem Set HOSTNAME=127.0.0.1 here (or NINEROUTER_HOST) for local-only binding.
if not defined HOSTNAME set HOSTNAME=0.0.0.0
set NEXT_PUBLIC_BASE_URL=http://localhost:%PORT%

node custom-server.js

echo.
echo [9router] Server stopped (errorlevel %errorlevel%).
pause
exit /b %errorlevel%

:CHECK_LOCAL
if defined LOCAL_RELEASE_DIR (
    echo [9router] Falling back to local release: %LOCAL_TAG%
    goto :START_SERVER
)

echo [9router] No local release available and download failed.
echo [9router] Please check your network connection or try again later.
echo.
pause
exit /b 1
