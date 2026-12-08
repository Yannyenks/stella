# stella-core

Service natif de Stella Constellation (Rust). Aucun agent ne parle directement au PC : chaque action
passe par l'**arbitre**, est **journalisée avec son inverse avant exécution**, puis exécutée par un
**pilote** avec la méthode choisie par l'arbitre.

| Crate | Rôle |
|---|---|
| `crates/types` | Modèle de données : Action (format JSON du cahier), Politique, Décision… |
| `crates/arbiter` | Règles : arrêt d'urgence, politiques (interdit > demander > autorisé), validation des effets externes et des actions irréversibles, quotas par minute, priorité à l'humain, choix sémantique > ciblé > bail de focus (300 ms, humain inactif depuis 2 s). L'intention ne participe à aucune décision. |
| `crates/journal` | SQLite WAL en ajout seul (déclencheurs anti-modification), rembobinage dans l'ordre inverse. |
| `crates/drivers` | Traits `InputDriver`, `AccessibilityDriver`, `DisplayDriver`, `CaptureDriver`, `SnapshotDriver` + pilotes factices. Pilotes Windows réels : phase 1. |
| `crates/service` | Binaire `stella-core` : gRPC (tonic) sur `\\.\pipe\stella-core` (Windows) ou socket Unix. |
| `proto/stella_core.proto` | Interface : Arbiter, Control, Journal, Health. |
| `clients/node` | Client Node sans dépendance native (HTTP/2 + protobufjs), utilisé par Electron et, en phase 1, par le serveur STELLA. |

## Compiler et tester

Windows (machine de développement, chaîne GNU sans espace dans les chemins) :

```bash
source stella-core/env-windows.sh
cd stella-core && cargo test && cargo build --release -p stella-core
cd ../desktop && npm test          # critères d'acceptation de la phase 0, binaire réel
```

Machine de fabrication (CI, MSVC / macOS / Linux) : `cargo test` puis `cargo build --release -p stella-core`.

## Critères d'acceptation de la phase 0

| Critère | Mesuré (portable i5, 8 décembre 2026) |
|---|---|
| Démarre avec l'application en moins de 2 s | 0,1 à 0,18 s |
| Redémarre seul en moins de 3 s après un plantage | 0,38 s |
| Action validée, journalisée avec son inverse avant exécution | test `action validée…` |
| Refus si l'humain travaille dans la fenêtre ou si une politique interdit | tests arbitre + `refus si…` |
| Arrêt d'urgence en moins de 200 ms (aller-retour compris) | test `arrêt d'urgence…` |
| Tests Rust et Node verts, binaire inclus dans les installateurs | 26 tests Rust, 5 tests Node, CI mise à jour |

## Lancer

```
stella-core [--data DOSSIER] [--pipe \\.\pipe\stella-core | --socket CHEMIN | --tcp 127.0.0.1:PORT]
```

Journaux structurés JSON sur la sortie standard (`RUST_LOG=debug` pour plus de détails).
