# Installe le contrôle du bureau de STELLA (Windows-MCP), puis redémarre STELLA.
# À lancer vous-même : clic droit > "Exécuter avec PowerShell". Laissez la fenêtre ouverte jusqu'à la fin.
$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot
$env:ANONYMIZED_TELEMETRY = 'false'

Write-Host 'Contrôle du bureau STELLA - installation' -ForegroundColor Cyan
Write-Host 'Téléchargement des composants (plusieurs minutes selon la connexion)...'

$ok = $false
for ($i = 1; $i -le 5 -and -not $ok; $i++) {
  Write-Host "  Tentative $i/5"
  & uvx --python 3.14 windows-mcp@0.9.1 --help *> "$root\.runtime\windows-mcp-install.log"
  if ($LASTEXITCODE -eq 0) { $ok = $true } else { Start-Sleep -Seconds 10 }
}

if (-not $ok) {
  Write-Host "Échec de l'installation. Détails : $root\.runtime\windows-mcp-install.log" -ForegroundColor Red
  Read-Host 'Appuyez sur Entrée pour fermer'
  exit 1
}

# Vérification : le serveur doit maintenant démarrer sans réseau.
& uvx --offline --python 3.14 windows-mcp@0.9.1 --help *> $null
if ($LASTEXITCODE -ne 0) {
  Write-Host 'Installation incomplète (dépendances manquantes en cache). Relancez ce script.' -ForegroundColor Red
  Read-Host 'Appuyez sur Entrée pour fermer'
  exit 1
}
Write-Host '  Composants installés et vérifiés' -ForegroundColor Green

Write-Host 'Redémarrage de STELLA...'
& "$root\stop-stella.ps1"
& "$root\start-stella.ps1"
Write-Host ''
Write-Host 'Terminé. Dans STELLA : Agents > STELLA > Ajouter des outils > serveur "bureau".' -ForegroundColor Cyan
Read-Host 'Appuyez sur Entrée pour fermer'
