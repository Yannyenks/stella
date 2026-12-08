Crée le design system complet et une application de démonstration pour **STELLA**, un collaborateur IA de bureau (Windows, macOS, Linux) qui planifie des missions, les exécute sur l'ordinateur de l'utilisateur avec de vrais outils, prouve chaque résultat et demande l'accord de l'utilisateur avant toute action sensible. Marché : entreprises et indépendants d'Afrique francophone, puis l'international. Interface entièrement en français, avec vouvoiement.

## Direction artistique
Image directrice : la **plume** du logo (une plume à trois lames, en dégradé indigo profond `#21006d` → violet vif `#8e00fb`). L'élan d'un trait sûr : STELLA rédige, signe et agit pour l'utilisateur, avec sa permission. Le produit doit inspirer la confiance d'un instrument de précision : sobre, dense, exact, premium. Niveau attendu : les meilleurs produits internationaux (Linear, Stripe, Arc), sans les copier. Le logo est fourni ; ne le redessine pas.

À proscrire : dégradés violet-bleu génériques sur les fonds, emoji, cartes à bordure gauche colorée, ombres sur tous les blocs, glassmorphism, illustrations de personnages. Le dégradé de la plume est réservé aux surfaces de marque (logo, écran de démarrage, en-tête des pages commerciales).

## Couleurs (thème clair / thème sombre), d'après la maquette de référence
- fond `#ffffff` / `#0e0720` (nuit violette) ; surface `#f6f2fd` / `#180f2e` ; carte `#ffffff` / `#1f1438`
- encre `#1c0b3d` / `#efe9ff` ; texte secondaire `#6b5f86` / `#a99cc8` ; filets `#e6ddf5` / `#30234f`
- **violet Stella** `#7653c4` / `#6d28d9` : action principale, curseur de Stella, éléments actifs ; texte blanc dessus
- violet lisible en texte `#6a4bb8` / `#a978ff` ; fond doux `#f2edfb` / `#2a1a4d` ; violet profond `#3b0a8f` (encarts de demande d'accord)
- halo de contrôle `#b9a3e6` / `#6d28d9` : bordure lumineuse autour de l'écran quand Stella a la main
- vert de validation `#12865a` / `#3ccf8e` (étapes terminées)
Un état s'affiche toujours avec un mot, jamais par la couleur seule. Contraste WCAG AA dans les deux thèmes. Focus clavier : anneau violet `#6a4bb8` / `#a978ff` plein de 3 px.

## Typographie (Google Fonts)
- **Outfit** 600 pour les titres : display-xl 64/68, display-l 44/48, h1 32/38, h2 24/30, h3 19/26, avec un interlettrage négatif de -0,01 à -0,02 em.
- **Inter** pour le texte : body-l 17/26 (réponses de STELLA), body 15/23, label 13/18 en 600, caption 12/16.
- **IBM Plex Mono** pour les données exactes (chemins, commandes, montants) : mono 13/20 ; metric 28/32 en 500, chiffres tabulaires.
Chiffres à la française : « 655 875 FCFA », « 18,40 $ ».

## Espace et formes
Grille de 4 px (4, 8, 12, 16, 24, 32, 48, 64). Rayons : 6 (champs), 10 (boutons, étapes), 16 (surfaces), 999 (pastilles). Une seule surface flotte à la fois avec une ombre douce : la barre de commande, ou la carte d'approbation. Tout le reste est plat, séparé par des filets. Transitions de 120 ms, respect de `prefers-reduced-motion`. 

## Composants à créer (avec tous leurs états)
1. **CommandBar** : grande zone de saisie (« Décrivez le résultat attendu, STELLA s'occupe du reste… »), puce de l'agent actif, formule et crédits restants, bouton d'envoi rond violet. Entrée envoie, Maj+Entrée va à la ligne.
2. **MissionStep** : numéro dans un disque, titre, spécialiste, nombre de tentatives, preuve vérifiée en mono, pastille d'état.
3. **StatusBadge** : Planifiée, En cours (point qui pulse), Bloquée, Réussie, Échouée, Annulée.
4. **ApprovalPrompt** : titre de l'action en langage courant, outil en mono, arguments exacts dans un bloc de code, conséquence (en rouge si irréversible), boutons « Approuver » (violet), « Toujours dans cette conversation », « Refuser ».
5. **AgentChip** : initiale sur un disque indigo profond, nom, modèle en mono (STELLA, Comptable, Commercial, Développeur, Analyste).
6. **Button** : primary (violet), secondary (contour), quiet, danger.
7. **Metric** : libellé en petites capitales, valeur en mono tabulaire, jauge fine qui passe en warning sous 15 %.
Ainsi que : barre latérale (indigo profond) avec Accueil, Missions, Agents, Automatisations, Documents, Mémoire, Paramètres ; champs de formulaire ; onglets ; menus ; notifications ; états vides ; chargements.

## Écrans de démonstration
1. **Accueil** : salutation, CommandBar au centre, missions en cours, crédits restants.
2. **Espace de mission** : objectif, plan d'étapes avec états et preuves, équipe d'agents, carte d'approbation en attente, fichiers produits, journal.
3. **Tarifs** : Starter 10 $, Business 30 $, Premium 139 $ (mise en avant), Entreprise sur devis ; paiement par carte et Mobile Money (Orange Money, MTN MoMo).
4. **Compte et crédits** : consommation par modèle, historique, recharge.
Données réalistes en FCFA et en dollars, jamais de lorem ipsum. Bascule Jour / Nuit / Système. Responsive jusqu'à 400 px.
