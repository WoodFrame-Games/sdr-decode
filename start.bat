@echo off
setlocal

set PORT=8791
set DIR=%~dp0

rem is it really our relay on that port, or some other program?
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:%PORT%/health' -UseBasicParsing -TimeoutSec 2; if ($r.StatusCode -eq 200 -and $r.Content -match 'sdr-decode-relay') { exit 0 } } catch {}; exit 1" >nul 2>&1
if %errorlevel%==0 (
    echo relay already running on %PORT%
) else (
    echo starting relay...
    start "SDR decode relay" /min node "%DIR%relay.js" %PORT%
    timeout /t 2 >nul
)

start "" "http://127.0.0.1:%PORT%/"
