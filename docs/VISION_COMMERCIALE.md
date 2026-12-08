# STELLA — Vision produit et architecture commerciale

> Version 0.1 — 2026-12-06 — Axe Holding

## 1. Le produit

**STELLA est un collaborateur IA qui travaille sur l'ordinateur de l'utilisateur** : il comprend une demande, la planifie, l'exécute avec de vrais outils (documents, code, navigateur, bureau, vidéo, design), délègue à une équipe d'agents spécialisés, prouve ce qu'il a fait et garde la mémoire de l'utilisateur, le tout sous sa supervision.

Positionnement : là où ChatGPT et Claude sont des assistants de conversation, et où Claude Code et Cowork sont des outils séparés, STELLA réunit **dans une seule application installée** ce que ces produits font séparément, avec trois différences :

1. **Missions vérifiées** : plan persistant, preuves obligatoires, reprise après coupure (moteur de missions, déjà opérationnel).
2. **Équipe d'agents** : Comptable, Commercial, Développeur, Analyste, coordonnés par STELLA.
3. **Ancrage local** : documents de la machine, applications installées, automatisations, avec des modèles locaux pour la confidentialité.

Marché d'entrée : TPE, PME, indépendants et administrations d'Afrique francophone (paiement Mobile Money, interface et voix en français, modèles locaux pour les connexions instables), puis l'international.

## 2. Formules

| | **Starter** | **Business** | **Premium** | **Entreprise** |
|---|---|---|---|---|
| Prix | 10 $ / mois | 30 $ / mois | 139 $ / mois | sur devis |
| Budget IA inclus (prix de vente) | 10 $ de crédits | 30 $ de crédits | 139 $ de crédits | contractuel ou clés du client |
| Coût IA réel maximal (marge ×4) | 2,50 $ | 7,50 $ | 34,75 $ | — |
| Modèles | Haiku, Sonnet, locaux | + Opus | + Fable, priorité | tous, y compris privés |
| Conversation, mémoire, documents | ✅ | ✅ | ✅ | ✅ |
| Fichiers, navigateur | ✅ | ✅ | ✅ | ✅ |
| Terminal, code | — | ✅ | ✅ | ✅ |
| Contrôle du bureau | — | ✅ (limité) | ✅ | ✅ |
| Équipe d'agents, missions | 1 agent | 4 agents | illimité | illimité |
| Automatisations | 3 | 20 | illimitées | illimitées |
| Vidéo, design, images | — | ✅ | ✅ | ✅ |
| Indexation des documents de la machine | 1 000 fichiers | 20 000 | illimitée | illimitée |
| Postes | 1 | 1 | 1 | multi-postes, SSO, console d'administration |
| Déploiement | application | application | application | sur site (on-premise), gestion des fonctionnalités |

Recharges de crédits à l'unité : packs de 10, 50 et 200 $, sans expiration pendant 12 mois.

**Règle de marge** : prix de vente d'un appel = coût fournisseur × 4 (300 % de marge brute). Les prix fournisseurs sont stockés dans une table versionnée, et le multiplicateur est réglable par formule.

## 3. Architecture

```
 ┌───────────────────────── Poste client ─────────────────────────┐
 │ STELLA Desktop (Windows / macOS / Linux) — installateur 1 clic  │
 │  • interface STELLA (web embarquée)                              │
 │  • moteur local : agents, missions, mémoire, outils MCP          │
 │  • base locale (PostgreSQL embarqué)                             │
 │  • modèles locaux (Ollama) en option                             │
 └──────────────┬──────────────────────────────────────────────────┘
                │ HTTPS, jeton de licence (sans aucune clé IA)
 ┌──────────────▼────────────── STELLA Cloud ──────────────────────┐
 │ Comptes et licences : inscription, appareils, formule active     │
 │ Passerelle IA : vérifie les droits → appelle le fournisseur →     │
 │   mesure les jetons → débite les crédits (registre immuable)      │
 │ Facturation : webhooks Paddle / Lemon Squeezy et Mobile Money     │
 │ Console admin : clients, consommation, marges, fonctionnalités    │
 │ Mises à jour : publication signée des versions de l'application   │
 └──────────────┬──────────────────────────────────────────────────┘
                │ clés IA d'Axe Holding (jamais exposées)
        Anthropic · OpenAI · Google · ElevenLabs · …
```

### Principes
- **Aucune clé IA chez le client** : toute consommation passe par la passerelle, qui mesure et facture.
- **Registre de crédits en partie double** : chaque appel crée une écriture (débit), chaque paiement une écriture (crédit). Le solde est calculé et jamais modifié directement, donc auditable et sans fraude possible par modification d'un compteur.
- **Réservation puis règlement** : avant un appel, la passerelle réserve un montant maximal, puis règle le coût réel. Un utilisateur ne peut pas dépasser son solde, même avec des appels en parallèle.
- **Droits par fonctionnalité** (feature flags) liés à la formule, vérifiés côté serveur et rappelés au client par la licence.
- **Licence hors ligne limitée** : l'application fonctionne 72 h sans connexion (modèles locaux), puis demande une revalidation.
- **Entreprise sur site** : même logiciel, avec une licence signée hors ligne, les clés du client et une console de gestion des fonctionnalités.

### Choix techniques
| Brique | Choix | Raison |
|---|---|---|
| Application de bureau | **Electron** (puis Tauri à étudier) | le serveur STELLA est en Node : Electron l'embarque tel quel ; installateurs signés pour les 3 systèmes avec electron-builder ; mise à jour automatique |
| Base locale | PostgreSQL embarqué | fin de la migration MongoDB → PostgreSQL requise : MongoDB (licence SSPL, 1 Go) n'est pas distribuable confortablement dans un produit commercial |
| STELLA Cloud | Node/TypeScript + PostgreSQL | même pile que le reste, une seule compétence à maintenir |
| Paiement par carte | **Paddle** ou **Lemon Squeezy** | marchand officiel (merchant of record) : TVA mondiale gérée, compatible avec une société africaine (Stripe ne l'est pas) |
| Mobile Money | **CinetPay**, **NotchPay** ou **Flutterwave** | Orange Money et MTN MoMo (Cameroun, Côte d'Ivoire, Sénégal…) |
| Hébergement | VPS européen ou africain (Hetzner, OVH, ou un centre de données à Douala ou Abidjan) | coût, latence, souveraineté |
| Signature du code | certificats Windows (EV) et Apple Developer | indispensable pour éviter les alertes « application dangereuse » |

## 4. Feuille de route

| Phase | Contenu | Résultat |
|---|---|---|
| **C1 — Fondations commerciales** | STELLA Cloud : comptes, formules, droits, registre de crédits, passerelle IA avec marge ×4 | un utilisateur payant consomme l'IA via ses crédits |
| **C2 — Facturation** | Paddle ou Lemon Squeezy, puis Mobile Money ; webhooks ; renouvellements ; recharges | encaissement automatique |
| **C3 — Fin de la migration PostgreSQL** | les 50 domaines restants ; suppression de MongoDB | application distribuable |
| **C4 — STELLA Desktop** | Electron, installateur en 1 clic (Windows, puis macOS et Linux), assistant de premier lancement, mises à jour automatiques | téléchargement public |
| **C5 — Console d'administration** | clients, consommation, marges, fonctionnalités par formule | pilotage de l'activité |
| **C6 — Entreprise** | licence hors ligne signée, multi-postes, SSO, déploiement sur site | contrats Entreprise |
| **C7 — Différenciation** | voix temps réel, indexation de la machine, images, connecteurs métier | leadership produit |

## 5. Points juridiques à valider (avocat)
- **Conditions des fournisseurs IA** : la revente d'un service construit sur l'API est permise (« Customer Applications ») dans le respect des politiques d'usage ; la revente brute de clés ne l'est pas. Le modèle passerelle respecte ce cadre. À faire confirmer.
- **Licences** : LibreChat (MIT) autorise l'usage commercial, à condition de conserver sa notice. MongoDB (SSPL) doit être retiré avant distribution (phase C3).
- **Données personnelles** : indexation des documents et contrôle du bureau. Consentement explicite, traitement local par défaut, politique de confidentialité, conformité RGPD et lois nationales (loi camerounaise 2024 sur les données personnelles).
- **Responsabilité** : actions automatisées sur la machine du client. Conditions d'utilisation qui encadrent l'approbation humaine.
