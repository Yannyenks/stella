# STELLA — Moteur de missions (conception)

> Statut : conception v0.1 (2026-12-06). Rien n'est encore implémenté. Ce document fixe le plan.

## 1. Objectif

Une demande comme « Automatise la facturation de mon entreprise » doit devenir une **mission** :
un objet persistant, avec un plan, des étapes affectées à des agents, des preuves de réussite,
et la capacité de reprendre après une coupure (redémarrage du PC, erreur d'API, approbation en attente).

## 2. Ce que le socle fournit déjà (à réutiliser, pas à réécrire)

| Besoin | Brique existante |
|---|---|
| Exécution d'agents avec outils | agents + MCP (fichiers, terminal, navigateur, bureau, google) |
| Délégation | sous-agents (Comptable, Commercial, Développeur, Analyste) |
| Reprise d'un agent interrompu | `checkpointer` durable (MongoDB) |
| File d'attente fiable, rejeux, lettres mortes | moteur `agents/triggers` (idempotent, avec lease) |
| Déclenchement planifié / sur événement | `schedules` et `events` |
| Humain aux commandes | `toolApproval` (approbation par outil) |

## 3. Ce qui manque (le vrai travail)

1. **Objet Mission** (PostgreSQL, nouveau domaine STELLA) :
   `missions (id, owner, objectif, critères_de_réussite, état, créée, mise_à_jour)`,
   `mission_steps (id, mission_id, ordre, dépend_de[], agent_id, consigne, état, tentatives)`,
   `mission_evidence (id, step_id, type: fichier|commande|test|url|capture, contenu, vérifiée)`,
   `mission_events (journal d'audit horodaté)`.
   États : `planifiée → en_cours → bloquée | à_valider → réussie | échouée | annulée`.
2. **Planificateur** : STELLA produit un plan **structuré** (sortie JSON validée par schéma), et non du texte libre. Chaque étape a un critère de réussite vérifiable.
3. **Exécuteur** : chaque étape devient une livraison du moteur `triggers` (mode `fire`, clé d'ordre = mission). Les étapes indépendantes partent en parallèle, les dépendantes attendent.
4. **Vérificateur** : un agent distinct de l'exécutant contrôle les preuves (relit le fichier, relance le test) avant de passer l'étape à `réussie`. Sans preuve, l'étape reste `à_valider`.
5. **Outils MCP « mission »** exposés à STELLA : `mission_create`, `mission_add_step`, `step_report_evidence`, `mission_status`. C'est ainsi que la conversation pilote le moteur.
6. **Espace Mission** dans l'interface : objectif, plan, étapes et état en direct, preuves, fichiers produits, actions en attente d'approbation, rapport final.

## 4. Ordre de réalisation

| Étape | Livrable | Critère d'acceptation |
|---|---|---|
| M1 | Tables et domaine PostgreSQL, testés sur contrat | création, lecture et transitions d'état testées |
| M2 | Serveur MCP « mission » (outils ci-dessus) | STELLA crée une mission de 3 étapes depuis une conversation |
| M3 | Exécution via `triggers`, reprise après redémarrage | mission interrompue (arrêt de STELLA) puis terminée après relance |
| M4 | Vérificateur indépendant et preuves | une étape sans preuve reste `à_valider` |
| M5 | Espace Mission (interface) | suivi en direct, approbation depuis la page |

Estimation : M1 à M3 en quelques jours de travail, M4 et M5 ensuite.
