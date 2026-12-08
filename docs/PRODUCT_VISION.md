# STELLA — Vision produit

> Statut : proposition v0.1 — à valider avant toute implémentation
> Source : Cahier des charges général v1.0 (Master Edition)
> Date : 2026-12-04

## 1. Énoncé de vision

Un utilisateur formule un objectif. STELLA comprend le besoin, mobilise les bonnes ressources (modèles, agents, outils, connecteurs), réalise le travail dans un cadre autorisé, **vérifie le résultat à partir de preuves**, puis restitue un livrable exploitable.

La valeur de STELLA ne tient pas au nombre de modèles ou d'agents disponibles. Elle tient à trois qualités :

1. **L'orchestration.** Une mission est découpée, attribuée, suivie et reprise après incident.
2. **La vérification.** Le succès d'une tâche est établi par des preuves (fichiers, tests, réponses API), jamais par la seule affirmation d'un modèle.
3. **Le contrôle.** L'utilisateur garde la main sur tout ce qui est sensible, et chaque action est traçable.

## 2. Utilisateurs cibles

| Persona | Besoin principal | Modules clés |
|---|---|---|
| **Indépendant / dirigeant de TPE** | Déléguer l'administratif, les documents et l'analyse | Cowork, Research, Automation |
| **Développeur** | Agent de code autonome, multi-modèles, local ou cloud | Code Engine, Model Hub |
| **Analyste / consultant** | Recherche sourcée, synthèse documentaire, données | Research, Data, Cowork |
| **Administrateur système** | Diagnostic et audit défensif sur un périmètre autorisé | System Intelligence |
| **Équipe** | Missions partagées, agents communs, gouvernance | Agent Teams, Security Core |

**Persona prioritaire pour les phases 1 à 5 : l'utilisateur individuel technique, en mode local** (le porteur du projet). L'édition équipe/organisation n'arrive qu'en phase 12. Ce choix évite de construire trop tôt du multi-tenant.

## 3. Principes produit (rappel et interprétation opérationnelle)

| Principe | Traduction concrète |
|---|---|
| Model Agnostic | Un format de message canonique interne et un adaptateur par fournisseur. Aucun module ne dépend d'un SDK fournisseur. |
| Local First | Le serveur, la base et les modèles Ollama tournent sur la machine. Le cloud est optionnel. |
| Cloud Ready | Configuration par variables d'environnement et workers sans état. Le même code sert en local et sur serveur. |
| Human in Control | Une politique de permissions est évaluée avant chaque action. Les actions sensibles exigent une approbation explicite. |
| Agentic by Design | Les missions sont des objets persistants, avec un plan, des étapes et des états. |
| Persistent Intelligence | La mémoire est explicite, visible, modifiable et supprimable par l'utilisateur. |
| Modular Architecture | Monolithe modulaire : des modules isolés derrière des interfaces, extractibles plus tard. |
| Security by Design | Moindre privilège, sandbox obligatoire pour l'exécution de code, secrets hors du contexte des modèles. |
| Observable Execution | Chaque étape produit des événements, des journaux et des preuves consultables. |
| Extensibility | Registres : fournisseurs, outils, agents, connecteurs. Plugins à partir de la phase 12. |

## 4. Ce que STELLA n'est pas (hors périmètre explicite)

- Un outil offensif. Les capacités de sécurité sont **défensives** et limitées aux environnements autorisés (voir SECURITY_ARCHITECTURE.md).
- Un système qui agit sans autorisation. Aucune action sensible ne peut être déclenchée par une seule initiative proactive.
- Un produit dont la qualité serait garantie par le seul choix des modèles. La qualité des agents est **mesurée** par des évaluations.
- Une livraison simultanée de tous les modules. Le cahier des charges décrit la cible ; la feuille de route décrit l'ordre de livraison.

## 5. Indicateurs de succès

| Indicateur | Mesure | Cible indicative |
|---|---|---|
| Taux de missions vérifiées | missions `succeeded` avec preuves / missions terminées | > 80 % sur la suite d'évaluation interne |
| Faux succès | missions déclarées réussies mais invalidées par l'utilisateur | < 5 % |
| Interventions humaines | approbations et clarifications par mission | en baisse à chaque version, sans baisse de la sécurité |
| Coût par mission réussie | coût fournisseurs / missions vérifiées | suivi par type de mission |
| Latence du premier token (chat) | p50 / p95 | < 1,5 s / < 4 s (fournisseur cloud) |
| Reprise après incident | missions reprises sans perte après un redémarrage | 100 % des missions persistées |

## 6. Positionnement

Les produits de référence (Claude Code, Claude Cowork, ChatGPT, OpenAI Codex, outils d'automatisation) servent de **références fonctionnelles**. STELLA ne réutilise ni leur code, ni leur marque, ni leur interface. Elle peut en revanche s'appuyer sur leurs API publiques comme fournisseurs de modèles.

Différenciateurs visés :

1. **Multi-fournisseurs réel**, avec un routage contrôlé par l'utilisateur et des règles de confidentialité (« ces données ne quittent pas la machine »).
2. **Vérification fondée sur des preuves**, qui fait partie du modèle de données (`evidence`) et non d'un simple prompt.
3. **Local first**, avec une bascule hybride décidée par opération.
4. **Traçabilité complète** : journal d'audit chaîné et rejouable.

## 7. Modèle économique (pistes, phase 12+)

Une édition personnelle open source, puis des éditions Pro, Équipe et Entreprise (SSO, gouvernance, déploiement privé), un hébergement managé et une marketplace. **La licence open source du cœur doit être choisie en phase 0** : Apache-2.0 est recommandée, compatible avec un usage commercial et avec les dépendances retenues (voir TECH_STACK.md §6).

Les coûts des fournisseurs d'IA restent **à la charge de l'utilisateur via ses propres clés** (BYOK) dans les éditions auto-hébergées. Ce choix sépare clairement le coût d'infrastructure du coût des modèles.
