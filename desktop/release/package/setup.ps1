#!/usr/bin/env pwsh
<#
.SYNOPSIS
    AD NOVA AI CODER - Desktop Installer
.DESCRIPTION
    Installs AD NOVA AI CODER desktop app with local server support.
    Automatically installs Bun runtime if not present.
#>
param(
    [switch]$NoLaunch,
    [switch]$NoInstallBun
)

$ErrorActionPreference = 'Stop'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$AppDir = Join-Path $env:ProgramFiles "AD NOVA AI CODER"
$DataDir = Join-Path $env:APPDATA "AD NOVA"

Write-Host "========================================" -ForegroundColor Cyan
Write-Host "   AD NOVA AI CODER - Desktop Installer" -ForegroundColor Cyan
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""

# Function to show progress
function Show-Progress {
    param([string]$Message)
    Write-Host $Message -ForegroundColor Green
}

# Check if Bun is installed
function Test-BunInstalled {
    try {
        & bun --version 2>$null | Out-Null
        return $true
    } catch {
        return $false
    }
}

# Install Bun if not present
function Install-Bun {
    Write-Host "Installing Bun runtime..." -ForegroundColor Yellow
    try {
        iwr -useb https://bun.sh/install.ps1 | iex
    } catch {
        Write-Host "WARNING: Could not automatically install Bun." -ForegroundColor Yellow
        Write-Host "Please install Bun manually from https://bun.sh" -ForegroundColor Yellow
        Write-Host "Then run: launch-adnova.bat" -ForegroundColor Yellow
        return $false
    }
    return Test-BunInstalled
}

# Create directories
Show-Progress "Creating application directory..."
New-Item -ItemType Directory -Path $AppDir -Force | Out-Null
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null

# Copy files
Show-Progress "Copying application files..."
Get-ChildItem -Path $ScriptDir -Exclude @("setup.ps1", "adnova-setup.sed", "launch-adnova.bat") | ForEach-Object {
    Copy-Item -Path $_.FullName -Destination $AppDir -Recurse -Force
}

# Create launcher shortcut on desktop
$DesktopPath = [Environment]::GetFolderPath("Desktop")
$ShortcutPath = Join-Path $DesktopPath "AD NOVA AI CODER.lnk"
$WScriptShell = New-Object -ComObject WScript.Shell
$Shortcut = $WScriptShell.CreateShortcut($ShortcutPath)
$Shortcut.TargetPath = Join-Path $AppDir "launch-adnova.bat"
$Shortcut.WorkingDirectory = $AppDir
$Shortcut.Description = "AD NOVA AI CODER"
$Shortcut.IconLocation = Join-Path $AppDir "build\icon.png"
$Shortcut.Save()

# Install Bun if not present
if (-not $NoInstallBun) {
    if (-not (Test-BunInstalled)) {
        $bunInstalled = Install-Bun
        if (-not $bunInstalled) {
            Write-Host "`nWARNING: Bun not installed. AD NOVA requires Bun to run." -ForegroundColor Red
            Write-Host "Please install Bun from https://bun.sh and then run launch-adnova.bat" -ForegroundColor Yellow
        }
    } else {
        Show-Progress "Bun is already installed."
    }
}

Write-Host ""
Write-Host "========================================" -ForegroundColor Cyan
Write-Host "   Installation Complete!" -ForegroundColor Green
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "Installed to: $AppDir"
Write-Host "Data stored at: $DataDir"
Write-Host ""

if (-not $NoLaunch) {
    Write-Host "Launching AD NOVA AI CODER..." -ForegroundColor Cyan
    Start-Process -FilePath (Join-Path $AppDir "launch-adnova.bat") -WorkingDirectory $AppDir
} else {
    Write-Host "To start AD NOVA AI CODER, run:" -ForegroundColor Yellow
    Write-Host "  launch-adnova.bat" -ForegroundColor Yellow
    Write-Host "Or use the desktop shortcut: AD NOVA AI CODER.lnk" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "Thank you for using AD NOVA AI CODER!" -ForegroundColor Cyan