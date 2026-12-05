@echo off
setlocal
rem Relevo for Windows: downloads the latest published version from GitHub and installs it
rem (the agents' host as a service, plus the desktop app). Double-click it; it asks for administrator rights.
set "RELEVO_SELF=%~f0"
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath $env:RELEVO_SELF -Verb RunAs"
  exit /b
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$t = [IO.File]::ReadAllText($env:RELEVO_SELF); iex $t.Substring($t.LastIndexOf('#' + '#POWERSHELL##'))"
echo.
pause
exit /b

##POWERSHELL##
# Runs elevated. Plain ASCII on purpose: Windows PowerShell 5.1 reads this file in the ANSI code page.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$repo = 'iCasula/Relevo'
# Messages in Spanish on a Spanish Windows, in English otherwise.
$spanish = (Get-UICulture).TwoLetterISOLanguageName -eq 'es'
function L([string]$en, [string]$es) { if ($spanish) { $es } else { $en } }
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Write-Host ''
  Write-Host (L '  Relevo for Windows' '  Relevo para Windows') -ForegroundColor Cyan
  Write-Host ''

  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host (L 'Relevo needs Node.js (20 or later) and it is not installed.' 'Relevo necesita Node.js (20 o posterior) y no esta instalado.')
    if (Get-Command winget -ErrorAction SilentlyContinue) {
      $answer = Read-Host (L 'Install it now with winget (Node.js LTS)? [Y/n]' 'Lo instalo ahora con winget (Node.js LTS)? [S/n]')
      if ($answer -notmatch '^[nN]') {
        winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
        $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
      }
    }
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
      throw (L 'Install Node.js LTS (https://nodejs.org) and open this installer again.' 'Instala Node.js LTS (https://nodejs.org) y vuelve a abrir este instalador.')
    }
  }

  # The newest release, read from its own files (not the GitHub API, which limits requests per IP); it must be
  # signed (manifest.sig), as the updater requires.
  function Get-Text([string]$u) {
    $r = Invoke-WebRequest -Uri $u -UseBasicParsing -Headers @{ 'User-Agent' = 'relevo-installer' }
    if ($r.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($r.Content) } else { $r.Content }
  }
  $manifest = Get-Text "https://github.com/$repo/releases/latest/download/manifest.json" | ConvertFrom-Json
  try { $null = Get-Text "https://github.com/$repo/releases/latest/download/manifest.sig" } catch { throw (L 'The latest version is not signed yet: try again in a few minutes.' 'La ultima version aun no esta firmada: prueba de nuevo en unos minutos.') }
  $ref = $manifest.tag
  if ($ref -notmatch '^v?\d+\.\d+\.\d+$') { throw (L 'No published version was found.' 'No encuentro ninguna version publicada.') }
  $url = "https://codeload.github.com/$repo/zip/refs/tags/$ref"
  Write-Host (L "Downloading Relevo $ref..." "Descargando Relevo $ref...")
  $work = Join-Path $env:TEMP ('relevo-install-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $work | Out-Null
  $zip = Join-Path $work 'relevo.zip'
  Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
  Expand-Archive -Path $zip -DestinationPath $work
  $root = Get-ChildItem $work -Directory | Select-Object -First 1
  $installer = Join-Path $root.FullName 'Host\deploy\install-windows.ps1'
  if (-not (Test-Path $installer)) { throw (L "Version $ref does not include the Windows installer." "La version $ref no trae el instalador de Windows.") }

  $params = @{}
  if (-not (Test-Path (Join-Path $env:LOCALAPPDATA 'RelevoHost\host.env'))) {
    $default = Join-Path $HOME 'Projects'
    $projects = Read-Host (L "Folder with your projects [$default]" "Carpeta con tus proyectos [$default]")
    $params['Projects'] = $(if ($projects) { $projects } else { $default })
  }
  & $installer @params
  Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host ''
  Write-Host (L 'Done. Open "Relevo" from the Start menu or the desktop.' 'Listo. Abre "Relevo" desde el menu Inicio o el escritorio.') -ForegroundColor Green
} catch {
  Write-Host ''
  Write-Host (L "Could not install: $($_.Exception.Message)" "No se ha podido instalar: $($_.Exception.Message)") -ForegroundColor Red
}
