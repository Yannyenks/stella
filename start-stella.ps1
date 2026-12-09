# Démarre STELLA : PostgreSQL, MongoDB, puis le serveur (http://localhost:3080).
# Usage : clic droit > "Exécuter avec PowerShell", ou : powershell -ExecutionPolicy Bypass -File start-stella.ps1
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$rt = Join-Path $root '.runtime'
$app = Join-Path $root 'platform'

function Test-Port([int]$port) {
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $client.Connect('127.0.0.1', $port)
    $client.Close()
    return $true
  } catch { return $false }
}

function Wait-Port([int]$port, [string]$name, [int]$seconds = 60) {
  for ($i = 0; $i -lt $seconds; $i++) {
    if (Test-Port $port) { Write-Host "  $name prêt (port $port)" -ForegroundColor Green; return }
    Start-Sleep -Seconds 1
  }
  throw "$name n'a pas démarré sur le port $port (voir les journaux dans $rt)"
}

Write-Host 'STELLA - démarrage' -ForegroundColor Cyan

# 1. PostgreSQL 16 (domaines STELLA)
if (Test-Port 5433) {
  Write-Host '  PostgreSQL déjà démarré'
} else {
  # Lancé détaché : le serveur hérite des flux de pg_ctl, les lire bloquerait le script.
  Start-Process -FilePath "$rt\pgsql\bin\pg_ctl.exe" -WindowStyle Hidden `
    -ArgumentList @('-D', "`"$rt\pgdata`"", '-l', "`"$rt\pg.log`"", 'start')
  Wait-Port 5433 'PostgreSQL'
}

# 2. MongoDB (domaines pas encore migrés)
if (Test-Port 27017) {
  Write-Host '  MongoDB déjà démarré'
} else {
  Start-Process -FilePath "$rt\mongodb\bin\mongod.exe" -WindowStyle Hidden -ArgumentList @(
    '--dbpath', "`"$rt\mongodata`"", '--bind_ip', '127.0.0.1', '--port', '27017',
    '--logpath', "`"$rt\mongod.log`"", '--logappend')
  Wait-Port 27017 'MongoDB'
}

# 3. Ollama (modèles locaux) : facultatif
if (Test-Port 11434) {
  Write-Host '  Ollama disponible (modèles locaux)' -ForegroundColor Green
} else {
  Write-Host "  Ollama n'est pas lancé : les modèles locaux seront indisponibles" -ForegroundColor Yellow
}

# 3 bis. stella-core (arbitre de Constellation) : toutes les actions des agents sur le PC passent par lui
$coreExe = 'C:\stella-build\target\release\stella-core.exe'
if (Test-Path '\\.\pipe\stella-core') {
  Write-Host '  Arbitre stella-core déjà démarré'
} elseif (Test-Path $coreExe) {
  $coreData = Join-Path $rt 'core'
  New-Item -ItemType Directory -Force -Path $coreData | Out-Null
  Start-Process -FilePath $coreExe -WindowStyle Hidden -ArgumentList @('--data', "`"$coreData`"", '--branches', "`"$(Join-Path $PSScriptRoot 'workspace\.stella-branches')`"") `
    -RedirectStandardOutput (Join-Path $rt 'stella-core.log') -RedirectStandardError (Join-Path $rt 'stella-core-erreurs.log')
  Write-Host '  Arbitre stella-core prêt' -ForegroundColor Green
}

# 4. Voix de STELLA (parole et écoute, sur la machine) : facultative, chargée en arrière-plan
if (Test-Port 8890) {
  Write-Host '  Voix de STELLA déjà démarrée'
} elseif (Test-Path "$rt\voice\Scripts\python.exe") {
  $vlog = Join-Path $rt 'stella-voice.log'
  Start-Process -FilePath 'cmd.exe' -WorkingDirectory (Join-Path $root 'voice') -WindowStyle Hidden `
    -ArgumentList '/c', "set PYTHONIOENCODING=utf-8&& set HF_HUB_DISABLE_SYMLINKS_WARNING=1&& `"$rt\voice\Scripts\python.exe`" server.py > `"$vlog`" 2>&1"
  Write-Host '  Voix de STELLA : chargement en arrière-plan (quelques minutes)' -ForegroundColor Green
}

# 5. Serveur STELLA
if (Test-Port 3080) {
  Write-Host '  Serveur STELLA déjà démarré'
} else {
  $log = Join-Path $rt 'stella-server.log'
  # Agents de base (STELLA et ses spécialistes) : créés s'ils manquent, utilisables par tous les comptes.
  $env:STELLA_SEED_AGENTS = Join-Path $root 'desktop\seed\agents.json'
  Start-Process -FilePath 'cmd.exe' -WorkingDirectory $app -WindowStyle Hidden `
    -ArgumentList '/c', "npm run backend > `"$log`" 2>&1"
  Wait-Port 3080 'Serveur STELLA' 180
}

Write-Host ''
Write-Host 'STELLA est prêt : http://localhost:3080' -ForegroundColor Cyan
Start-Process 'http://localhost:3080'
