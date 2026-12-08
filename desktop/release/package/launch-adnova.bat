@echo off
setlocal

echo ========================================
echo   AD NOVA AI CODER - Desktop Installer
echo ========================================
echo.

REM Set the application directory
set ADNOVA_DIR=%~dp0
cd /d "%ADNOVA_DIR%"

REM Check if Bun is installed
echo Checking for Bun runtime...
where bun >nul 2>&1
if errorlevel 1 (
    echo Bun is not installed.
    echo.
    echo Please install Bun from https://bun.sh
    echo Or run: powershell -c "iwr -useb https://bun.sh/install.ps1 | iex"
    echo.
    echo After installing Bun, run this script again.
    pause
    exit /b 1
)

echo Bun found. Starting AD NOVA server...
echo.

REM Set environment variables
set ADNOVA_PORT=4310
set ADNOVA_HOST=127.0.0.1
set ADNOVA_PUBLIC_URL=http://127.0.0.1:4310
set ADNOVA_DATA_DIR=%USERPROFILE%\adnova-data
set ADNOVA_ALLOW_REGISTRATION=1
set ADNOVA_MOCK_PROVIDER=1

REM Start the server in the background
start /b bun run server/src/index.ts

REM Wait for the server to start
echo Waiting for server to start...
set /a count=0
:waitloop
if %count% geq 60 goto timeout
timeout /t 2 >nul
curl -s -m 2 "http://127.0.0.1:4310/api/health" >nul 2>&1
if errorlevel 1 (
    set /a count+=1
    goto waitloop
)

echo Server started successfully!
echo.

REM Open the browser
start "" "http://127.0.0.1:4310"

echo AD NOVA AI CODER is running!
echo Open your browser at: http://127.0.0.1:4310
echo.
echo Press any key to stop the server and exit...
pause >nul

REM Stop the server
taskkill /f /im bun.exe >nul 2>&1
exit /b 0

:timeout
echo ERROR: Server failed to start within 120 seconds.
pause
exit /b 1