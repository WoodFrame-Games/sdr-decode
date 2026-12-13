@echo off
setlocal

set PORT=8791
set DIR=%~dp0

rem already running? a bound listener on the port means relay.js is alive
powershell -NoProfile -Command "if ((Test-NetConnection -ComputerName 127.0.0.1 -Port %PORT% -WarningAction SilentlyContinue -InformationLevel Quiet)) { exit 0 } else { exit 1 }" >nul 2>&1
if %errorlevel%==0 (
    echo relay already running on %PORT%
) else (
    echo starting relay...
    start "SDR decode relay" /min node "%DIR%relay.js" %PORT%
    timeout /t 2 >nul
)

start "" "http://127.0.0.1:%PORT%/"
