# STELLA — Migration MongoDB → PostgreSQL

> Statut : plan v0.1 — décidé le 2026-12-05 (choix : réécriture complète, pas FerretDB)
> Base : LibreChat v0.8.9 (`platform/`, branche `stella`)

## 1. Constat de départ

| Mesure | Valeur |
|---|---|
| Collections Mongo (schémas Mongoose) | 55 |
| Lignes de code dans `packages/data-schemas/src` (hors tests) | ~111 000 |
| Fichiers hors `data-schemas` qui importent `mongoose` directement (hors tests) | 93 |
| Fichiers utilisant `findOneAndUpdate` | 55 |
| Fichiers avec index TTL (`expires` / `expireAfterSeconds`) | 47 |
| Fichiers avec transactions Mongo (`startSession` / `withTransaction`) | 12 |
| Fichiers avec `$lookup` / `aggregate` | 11 / 4 |
| Fichiers avec change streams (`.watch`) | 5 |
| Fichiers liés à la synchro Meilisearch (`mongoMeili`) | 11 |

**Point clé :** LibreChat a lui-même commencé une migration native vers PostgreSQL (commit `42219ec8e`, 11/11/2026). Le premier domaine porté est celui des favoris d'outils (`packages/data-schemas/src/postgres/`), avec une bascule par configuration (`persistence.favorites: mongo | postgres` dans `librechat.yaml`). Ce code exige **PostgreSQL 16**.

**Décision : on suit le même modèle que le projet amont** (mêmes interfaces de méthodes, un backend par domaine, bascule par configuration) au lieu de réécrire en parallèle. Ainsi, chaque domaine que l'amont portera plus tard pourra être récupéré par fusion, sans conflit d'architecture.

## 2. Principes

1. **Même contrat, autre moteur.** Chaque domaine expose déjà une interface de méthodes (`createXxxMethods(mongoose)`). On écrit `createPostgresXxxMethods(db)` avec la **même signature** et les mêmes types de retour. Les appelants ne changent pas.
2. **SQL explicite, sans ORM.** On reste aligné sur l'amont : `pg` (node-postgres) et des requêtes paramétrées. Aucune nouvelle dépendance.
3. **Migrations versionnées.** Une table `stella_schema_migrations (domain, version, checksum, applied_at)`, des migrations SQL par domaine, appliquées sous verrou consultatif (`pg_advisory_xact_lock`). Le checksum est vérifié au démarrage.
4. **Isolation multi-tenant.** Chaque requête passe par `resolveTenantScope` / `tenantFilter` / `stampTenantOnDocument` (`src/tenant/policy.ts`), comme le fait la version Postgres des favoris. Chaque domaine passe la suite `describeTenantIsolationConformance`.
5. **Identifiants.** On conserve des identifiants texte au format ObjectId (24 caractères hexadécimaux) générés côté application. Les URLs, les clés de cache et les données importées restent ainsi compatibles.
6. **Bascule par domaine, jamais par requête.** `persistence.<domaine>: mongo | postgres`, choisi au démarrage uniquement.
7. **Import de données.** Pour chaque domaine, un import Mongo → Postgres idempotent, avec un comptage de vérification. Ce point est prévu même si la base actuelle est vide, car il est indispensable à une mise à jour en production.
8. **Équivalences des fonctions propres à Mongo :**

| Mongo | PostgreSQL |
|---|---|
| Index TTL | colonne `expires_at` + purge périodique (`DELETE … WHERE expires_at < now()`) + filtre à la lecture |
| `findOneAndUpdate` (upsert) | `INSERT … ON CONFLICT … DO UPDATE … RETURNING` |
| Transactions de session | `db.transaction()` (déjà fourni par `postgres/pool.ts`) |
| `$lookup` / `aggregate` | `JOIN`, CTE, `jsonb_agg` |
| Change streams (`.watch`) | `LISTEN` / `NOTIFY` |
| Sous-documents imbriqués | `jsonb` (indexé GIN si on y filtre), table fille si on y fait des jointures |
| Synchro Meilisearch (plugin `mongoMeili`) | recherche plein texte `tsvector` ; Meilisearch reste optionnel, alimenté par l'application |

## 3. Ordre de migration

L'ordre va des domaines sans dépendances vers le cœur, et du plus simple au plus risqué. **L'application continue de tourner à chaque étape** : les domaines non encore portés restent sur Mongo.

| Lot | Domaines | Risque | Pourquoi à ce stade |
|---|---|---|---|
| **0. Socle** | moteur de migrations, runtime de bascule générique, harnais de test Postgres | — | Prérequis commun |
| **1. Pilotes** | `banner`, `memory` | faible | Valident le modèle ; `memory` alimente le futur Memory Engine de STELLA |
| 2. Feuilles simples | `key`, `pluginAuth`, `preset`, `conversationTag`, `categories`, `agentCategory`, `promptGroup`/`prompt`, `codeEnvRef` | faible | Peu de relations |
| 3. Identité et accès | `user`, `session`, `token`, `passkey`, `refreshTokenBridge`, `openidRefreshFlight`, `role`, `group`, `systemGrant`, `accessRole`, `aclEntry` | **élevé** | Authentification : à couvrir par les tests e2e de connexion |
| 4. Facturation | `balance`, `transaction` | élevé | Exactitude des montants, transactions obligatoires |
| 5. Cœur conversationnel | `convo`, `message`, `share`, `toolCall`, `chatProject`, `fading` | **très élevé** | Chemin critique ; budgets de performance (`npm run lighthouse`) |
| 6. Agents et fichiers | `agent`, `agentApiKey`, `action`, `assistant`, `file`, `mcpServer`, `config`, `resourceLock` | élevé | Versions d'agents, ACL |
| 7. Skills | `skill*` (7 collections) | moyen | |
| 8. Planification et déclencheurs | `schedule`, `scheduleRun`, `queuedTurn*`, `trigger*` | élevé | Concurrence, verrous, files d'attente → `FOR UPDATE SKIP LOCKED` |
| 9. Observabilité | `auditLog` | moyen | Volume |
| **10. Retrait de Mongo** | suppression de `connectDb` Mongo au démarrage, scripts `config/*.js`, tests | élevé | Seulement quand tous les domaines sont en `postgres` et que la suite e2e passe |

### Avancement (2026-12-06)

| Domaine | Clé de config | État | Tests (Mongo / Postgres) |
|---|---|---|---|
| Socle (migrations, bascule, runtime) | — | ✅ | 10 tests runtime + 9 tests de config |
| `memory` | `memory` | ✅ | 16 / 17 |
| `key` (clés API chiffrées) | `key` | ✅ | 9+1 index / 9 |
| `pluginAuth` | `pluginAuth` | ✅ | 7 / 8 |
| `preset` | `preset` | ✅ | 10 / 10 |
| `banner` | `banner` | ⚠️ lecture seulement | scripts `config/update-banner.js` et `delete-banner.js` encore sur Mongo : **ne pas activer** |

Écarts de comportement assumés (PostgreSQL plus strict que Mongo) :
- **Unicité garantie** pour `memory`, `key`, `pluginAuth` et `preset`. Sous écritures simultanées, Mongo peut créer des doublons (vérifié par un test sur `memory`). Le test d'écritures simultanées ne s'exécute que sur Postgres.
- **`key`** : une clé expirée est supprimée dès sa lecture, au lieu d'attendre le passage du moniteur TTL de Mongo (≤ 60 s).
- **`key.deleteUserKey` sans `name`** ni `all` ne supprime rien. Sous Mongo, ce cas supprimait une clé quelconque de l'utilisateur.
- **`preset`** : seuls les filtres `{}` et `{ presetId: string }` sont acceptés. Tout autre filtre est refusé (protection contre l'injection d'opérateurs Mongo via `req.body`).

Le test amont `pool.spec.ts` (2 cas) échoue sous Windows uniquement : il importe un chemin `C:\…` au lieu d'une URL `file://`. Ce problème ne vient pas de STELLA.

## 4. Définition de « terminé » pour un domaine

- [ ] Migration SQL versionnée, avec checksum
- [ ] `createPostgresXxxMethods` avec la même signature que la version Mongo
- [ ] Les tests du domaine passent contre les **deux** moteurs (même suite paramétrée)
- [ ] La suite de conformité multi-tenant passe
- [ ] Import Mongo → Postgres plus test de comptage
- [ ] Usages directs de `mongoose.models.Xxx` hors `data-schemas` remplacés par des appels de méthodes
- [ ] `npx tsc --noEmit` propre dans chaque workspace modifié
- [ ] Bascule `persistence.<domaine>: postgres` testée en lançant réellement l'application

## 5. Estimation honnête

Les lots 0 et 1 représentent quelques jours. Les lots 2 à 9 couvrent environ 100 000 lignes de logique métier, avec des invariants subtils (concurrence, effacement RGPD, multi-tenant). **Comptez plusieurs semaines à quelques mois** selon le niveau d'exigence de test. Le lot 5 (conversations et messages) est le plus long et le plus risqué.

## 6. Environnement local

- PostgreSQL 16.16 portable : `.runtime/pgsql/` (aucun service Windows). Données dans `.runtime/pgdata/`.
- MongoDB portable : `.runtime/mongodb/`. Il reste nécessaire jusqu'au lot 10, car les domaines non portés y vivent encore.
- Variable de connexion : `STELLA_POSTGRES_URI`, référencée par `persistence.postgres.connectionStringEnv` dans `librechat.yaml`.
