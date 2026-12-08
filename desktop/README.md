# STELLA — application de bureau

Fenêtre STELLA, écran de démarrage, icône près de l'horloge (Ouvrir, Mode contrôle, Lancer au démarrage,
Journaux, Quitter). L'application démarre et arrête elle-même la base de données, le stockage des
conversations, la voix et le serveur.

## Développement

```bash
cd desktop
npm install
npm start          # utilise ../platform et ../.runtime de ce dépôt
```

## Fabriquer un installateur

1. Construire STELLA (`platform`) : `npm run build:data-provider`, `build:client-package`, `build:api`, `build:client`.
2. Préparer le contenu : `npm run prepare:resources` → `stage/stella` (1,9 Go environ).
   - Aucun secret n'est copié : le fichier d'environnement est un modèle nettoyé, contrôlé automatiquement.
   - Les chemins de la machine sont remplacés par des marqueurs, résolus au premier lancement.
3. Fabriquer :
   - Windows : `npm run dist:win` → `dist/STELLA-Installation-<version>.exe` (installation en un clic, sans droits administrateur).
   - macOS : `npm run dist:mac` → `.dmg` (à lancer sur un Mac).
   - Linux : `npm run dist:linux` → `.AppImage` et `.deb` (à lancer sur Linux).

Mac et Linux : `stage/stella/runtime` doit contenir les binaires de la plateforme visée (PostgreSQL 16,
`mongod`, `node`, `uv`) et `platform/node_modules` doit être installé sur cette plateforme (modules natifs).
La compression de l'installateur Windows prend environ une heure sur un processeur portable de 4 cœurs ;
quelques minutes sur une machine de fabrication.

## Premier lancement chez l'utilisateur

- Données dans le dossier de l'application (`%APPDATA%\STELLA\donnees` sous Windows) : base PostgreSQL et
  stockage des conversations neufs, secrets générés pour cette machine (`stella.env`), configuration
  (`librechat.yaml`), journaux.
- Dossier de travail de Stella : `Documents\STELLA`.
- Le premier compte créé devient administrateur ; les agents de base (STELLA, Comptable, Commercial,
  Développeur, Analyste) sont alors créés et partagés avec tous les utilisateurs (`seed/agents.json`).
- Clés des fournisseurs d'IA : saisies par l'utilisateur (aucune n'est livrée).
- Le premier démarrage peut prendre quelques minutes (lecture initiale des fichiers).

## À faire avant la distribution

- Signature de code (certificat Windows, identifiant Apple) : sans elle, Windows SmartScreen et macOS
  Gatekeeper affichent un avertissement.
- Voix : le modèle (environ 5 Go) n'est pas inclus ; prévoir un téléchargement à la demande.
- Brancher les clés d'IA sur STELLA Cloud (jeton de licence) au lieu de clés personnelles.
