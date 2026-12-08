# STELLA — Guide de démarrage

## Démarrer et arrêter

| Action | Commande |
|---|---|
| Démarrer | clic droit sur `start-stella.ps1` → **Exécuter avec PowerShell** (ouvre http://localhost:3080) |
| Arrêter proprement | clic droit sur `stop-stella.ps1` → **Exécuter avec PowerShell** |

Lancez toujours `stop-stella.ps1` avant d'éteindre le PC, pour que les bases de données s'arrêtent proprement.

## Premier lancement

1. Ouvrez http://localhost:3080 et cliquez sur **S'inscrire**. **Le premier compte créé devient administrateur.**
2. Choisissez un modèle avec le sélecteur en haut à gauche :
   - **Ollama (local)** : fonctionne tout de suite, sans clé, et rien ne quitte votre PC (`qwen2.5:3b`).
   - **Anthropic, OpenAI, Google, DeepSeek, Mistral** : cliquez sur ⚙️ à côté du fournisseur et collez votre clé API. Elle est chiffrée puis stockée dans PostgreSQL. Ne la collez jamais dans une conversation.

## Ce qui est disponible

- Conversations multi-modèles, avec titre automatique et historique.
- **Agents** : barre latérale → icône robot. Vous y créez des agents avec leurs instructions, outils et serveurs MCP.
- **Mémoire** : STELLA retient vos préférences entre les sessions (barre latérale → icône cerveau, pour consulter, modifier ou effacer).
- **Projets**, **prompts** enregistrés, **préréglages**, **favoris**.
- **Tâches planifiées** (automatisations), actives en mode local.

## Créer l'agent STELLA (fichiers, terminal, navigateur)

1. Barre latérale → **Agents** (icône robot) → **Créer un agent**.
2. Nom : `STELLA`. Fournisseur : **Anthropic**. Modèle : `claude-opus-5-5`, ou `claude-fable-5-2` pour les tâches les plus difficiles.
3. **Ajouter des outils** → serveurs MCP **fichiers**, **terminal** et **navigateur**.
4. Instructions conseillées :

   > Tu es STELLA. Pour chaque demande : reformule l'objectif, établis un plan en étapes, exécute-les avec tes outils, puis vérifie le résultat par des preuves (fichier créé, commande réussie, page affichée) avant d'annoncer qu'une tâche est terminée. Travaille dans le dossier workspace. Si une information manque ou si une action est irréversible, demande d'abord.

| Outil | Capacité | Garde-fou |
|---|---|---|
| **fichiers** | lire, créer et modifier des documents | limité à `Stella/workspace`. Lecture libre, écriture sur approbation |
| **terminal** | exécuter des commandes et des scripts, programmer | chaque commande demande votre approbation. Commandes système dangereuses bloquées. Fichiers limités à `workspace` |
| **navigateur** | naviguer, remplir des formulaires, extraire des pages (Edge) | chaque action demande votre approbation |

Pour les approbations, choisissez « une fois par conversation » pour aller plus vite sur une tâche longue. Évitez « toujours approuver » pour le terminal.

**Automatiser** : depuis une conversation avec l'agent, programmez une tâche récurrente (rapport quotidien, veille, traitement de fichiers…). Elle tourne tant que STELLA est démarré.

## Équipe d'agents

STELLA coordonne quatre spécialistes, qu'elle appelle automatiquement selon la mission :

| Spécialiste | Modèle | Outils | Domaine |
|---|---|---|---|
| Comptable | Claude Sonnet 5.5 | fichiers | factures, devis, budgets, trésorerie |
| Commercial | Claude Sonnet 5.5 | fichiers, navigateur | prospection, offres, e-mails, contenus |
| Développeur | Claude Opus 5.5 | fichiers, terminal | code, tests, scripts d'automatisation |
| Analyste | Claude Sonnet 5.5 | fichiers, navigateur | études de marché, veille, synthèses sourcées |

Exemple : « Analyse mes ventes du mois dans ventes.csv, prépare une relance pour les clients en retard et un script qui automatise ce rapport chaque lundi. » STELLA répartit le travail entre l'Analyste, le Commercial et le Développeur, puis consolide.

## Automatisations

Barre latérale → **Automatisations** :
- **Planifiées** : un agent s'exécute à heure fixe (rapport quotidien, veille hebdomadaire…).
- **Sur événement** : onglet **Connections** → source **Webhook**. Vous obtenez une adresse et un secret. Tout outil capable d'appeler une URL signée (script, logiciel métier, n8n, Zapier…) déclenche alors un agent. Une source externe sur Internet ne peut joindre STELLA que si le PC est exposé (tunnel) : en local, ce sont vos scripts et logiciels qui envoient les événements.

## Connecteurs Google (Gmail, Drive, Agenda, Docs, Sheets)

1. Ouvrez https://console.cloud.google.com/ → créez un projet « STELLA ».
2. **API et services → Bibliothèque** : activez Gmail API, Google Drive API, Google Calendar API, Google Docs API et Google Sheets API.
3. **Écran de consentement OAuth** : type « Externe », ajoutez votre adresse Gmail comme utilisateur de test.
4. **Identifiants → Créer → ID client OAuth → Application de bureau**. Copiez l'ID client et le secret.
5. Dans `platform/.env`, ajoutez :
   ```
   GOOGLE_OAUTH_CLIENT_ID=votre-id-client
   GOOGLE_OAUTH_CLIENT_SECRET=votre-secret
   ```
6. Dans `platform/librechat.yaml`, retirez les `#` du bloc `google:` (sous `mcpServers`).
7. Dans un PowerShell, préparez le serveur : `uvx workspace-mcp@2.9.0 --help`, et attendez la fin.
8. Relancez STELLA (`stop-stella.ps1` puis `start-stella.ps1`). À la première utilisation, Google vous demande d'autoriser l'accès dans le navigateur.
9. Agents → STELLA (et Commercial) → Ajouter des outils → serveur **google**.

Chaque action Google (envoyer un e-mail, créer un événement, modifier un fichier) demande votre approbation.

## Architecture locale

| Composant | Emplacement | Port |
|---|---|---|
| Application | `platform/` (basée sur LibreChat v0.8.9, licence MIT) | 3080 |
| PostgreSQL 16 | `.runtime/pgsql`, données dans `.runtime/pgdata` | 5433 |
| MongoDB 8.2 | `.runtime/mongodb`, données dans `.runtime/mongodata` | 27017 |
| Ollama | installation existante | 11434 |

Les mémoires, clés API, identifiants de plugins et préréglages sont stockés dans **PostgreSQL**. Le reste est encore dans MongoDB, en attendant la suite de la migration (voir `docs/MIGRATION_POSTGRESQL.md`).

Configuration : `platform/.env` (secrets, ne jamais partager) et `platform/librechat.yaml` (modèles, mémoire, stockage).

## En cas de problème

- Journaux : `.runtime/stella-server.log`, `.runtime/pg.log`, `.runtime/mongod.log`.
- « Ollama indisponible » : lancez l'application Ollama, puis relancez `start-stella.ps1`.

## Mode contrôle (Stella agit sur l'ordinateur)

Menu de gauche, icône écran, ou http://localhost:3080/controle.

- **Vue en direct** de l'écran principal, entourée d'un halo violet quand Stella a la main.
- **Pause** : Stella termine le geste en cours puis attend. **Reprendre la main** (bouton ou touche **Échap**, même hors de la fenêtre STELLA) : Stella n'agit plus sur la machine jusqu'à ce que vous cliquiez **Rendre la main à Stella**.
- Une pastille rappelle l'état sur toutes les pages tant que Stella a la main.
- **Ce que Stella peut toucher** : coupez à tout moment l'accès aux fichiers, à l'écran (souris, clavier), au navigateur ou au terminal. Le choix est gardé dans `%USERPROFILE%\.stella\controle.json`.
- Les mots de passe, clés, fichiers `.env`, dossiers `.ssh` et coffres de mots de passe sont **toujours refusés** aux outils de Stella.
- **Journal des actions** : chaque clic, saisie, lecture de fichier ou commande, avec son résultat (réussie, échouée, refusée).
- **Plan d'action** : la mission en cours du moteur de missions, étape par étape.

## Vos documents (scan de la machine)

Stella indexe les documents de votre ordinateur pour les retrouver par leur contenu : PDF, Word, Excel, PowerPoint, OpenDocument, textes, ainsi que les noms des images, vidéos et fichiers audio.

- Demandez simplement : « Retrouve la facture Orange de novembre », « Quels documents parlent du projet solaire ? », « Mes tableaux Excel modifiés ce mois-ci ».
- Le scan couvre votre dossier utilisateur et les autres disques. Il se relance seul toutes les 6 heures et ne relit que les fichiers modifiés.
- **Jamais indexés** : mots de passe, fichiers `.env`, clés et certificats, coffres de mots de passe, dossiers `.ssh`, fichiers dont le contenu révèle un secret, dossiers système et programmes. Si vous voulez que Stella utilise l'un de ces éléments, confiez-le-lui vous-même dans la conversation.
- Scan manuel : `node document-index/cli.mjs scan` (avec `STELLA_POSTGRES_URI`), état : `node document-index/cli.mjs etat`.
- Dossiers à scanner personnalisés : variable `STELLA_SCAN_ROOTS` (séparés par « ; »).

## Mode vocal (voix de STELLA)

- **Parler à Stella** : bouton micro dans la zone de saisie. La reconnaissance vocale (Whisper) tourne sur votre ordinateur, en français.
- **Écouter Stella** : bouton haut-parleur sous chaque réponse. La voix est celle de l'enregistrement de référence (`voice/voix/stella-reference.wav`), identique pour tous les utilisateurs.
- La voix démarre avec STELLA (`start-stella.ps1`) et se charge en arrière-plan. Journal : `.runtime/stella-voice.log`.
- Sur un ordinateur sans carte graphique, une phrase nouvelle prend 1 à 2 minutes à générer ; une phrase déjà prononcée revient instantanément (cache dans `voice/cache`).
- Changer de voix : remplacer `voice/voix/stella-reference.wav` (10 à 12 s, une seule personne, sans bruit, avec son accord écrit), vider `voice/cache`, redémarrer STELLA.
