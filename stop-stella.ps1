# Arrête proprement STELLA : serveur, MongoDB, PostgreSQL.
# À lancer avant de débrancher un disque ou d'éteindre, pour ne pas corrompre les bases.
$root = $PSScriptRoot
$rt = Join-Path $root '.runtime'
$app = Join-Path $root 'platform'

Write-Host 'STELLA - arrêt' -ForegroundColor Cyan

# 1. Serveur : le processus node qui écoute sur 3080
$conn = Get-NetTCPConnection -LocalPort 3080 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($conn) {
  Stop-Process -Id $conn.OwningProcess -Force
  Write-Host '  Serveur arrêté'
}

# 1 bis. Voix : le processus python qui écoute sur 8890
$voice = Get-NetTCPConnection -LocalPort 8890 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($voice) {
  Stop-Process -Id $voice.OwningProcess -Force
  Write-Host '  Voix arrêtée'
}

# 1 ter. stella-core
if (Get-Process stella-core -ErrorAction SilentlyContinue) {
  Stop-Process -Name stella-core -Force
  Write-Host '  Arbitre stella-core arrêté'
}

# 2. MongoDB : arrêt propre via la commande shutdown (vide les journaux sur disque)
if (Get-Process mongod -ErrorAction SilentlyContinue) {
  Push-Location $app
  # Le serveur coupe la connexion en s'arrêtant : on force la sortie du client (délai max 10 s).
  node -e "setTimeout(()=>process.exit(0),10000);const {MongoClient}=require('mongodb');(async()=>{const c=new MongoClient('mongodb://127.0.0.1:27017',{serverSelectionTimeoutMS:3000});await c.connect();try{await c.db('admin').command({shutdown:1})}catch(e){}process.exit(0)})().catch(()=>process.exit(0))" 2>$null
  Pop-Location
  Start-Sleep -Seconds 3
  Write-Host '  MongoDB arrêté'
}

# 3. PostgreSQL
& "$rt\pgsql\bin\pg_ctl.exe" -D "$rt\pgdata" -m fast stop 2>$null | Out-Null
Write-Host '  PostgreSQL arrêté'
