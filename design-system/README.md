STELLA est un collaborateur IA qui travaille sur l'ordinateur de l'utilisateur : il planifie une mission, l'exécute avec de vrais outils, prouve ce qu'il a fait et attend l'accord de l'utilisateur pour tout ce qui est sensible. L'interface doit inspirer la **confiance d'un instrument de précision**. L'image directrice est la **plume** du logo : l'élan d'un trait sûr, de l'indigo profond de la tige au violet vif des lames. Une plume, c'est l'outil de celui qui rédige, signe et décide : STELLA écrit et agit à la place de l'utilisateur, avec sa permission.

## Ton et rédaction

- Écrivez en français, en vouvoyant l'utilisateur. STELLA parle à la première personne : « J'ai vérifié les trois factures. »
- Nommez les choses comme l'utilisateur les connaît : *mission*, *étape*, *preuve*, *crédits*, *spécialiste*. Jamais *job*, *run*, *token*, *webhook* ni *tool call* à l'écran.
- Un bouton dit exactement ce qui va se passer, avec un verbe à l'infinitif : « Lancer la mission », « Approuver », « Exporter en PDF ».
- Une erreur dit ce qui s'est passé et comment s'en sortir : « Crédits insuffisants pour cette mission : 0,84 $ nécessaires, 0,30 $ disponibles. Rechargez ou choisissez Sonnet. »
- Pas d'emoji dans l'interface. Pas de point d'exclamation. Pas de promesse que STELLA ne peut pas prouver.
- Chiffres à la française : virgule décimale, espace fine pour les milliers (« 655 875 FCFA », « 18,40 $ »).

## Couleur

- Fond de page : `surface-000`. Surfaces posées : `surface-100`. Survol et retrait : `surface-200`. Les surfaces se séparent par un filet `line`, pas par une ombre.
- Texte : `ink` ; texte secondaire : `ink-muted`. Les deux lisent à plus de 4,5:1 sur les trois surfaces, de jour comme de nuit.
- `brand`, le violet de la plume, est la couleur signature. Réservez-le à **l'action principale** (une par zone), à l'élément actif et au logo. C'est un remplissage : pour du texte violet, utilisez `brand-ink`. Sur un fond `brand`, le texte est `on-brand`. L'élément actif repose sur `brand-soft`.
- Le dégradé de la plume, de `plume-start` à `plume-end`, est réservé aux surfaces de marque (logo, écran de démarrage, couverture, en-tête des pages commerciales). Jamais sur un bouton ni sur du texte courant.
- `night` est l'indigo profond de la plume : grandes surfaces d'identité (barre latérale de l'application, écran de démarrage). Le texte posé dessus est `ink-on-night`.
- `info` (bleu) signale ce qui est en cours et l'information. Le focus clavier utilise `focus` (violet `brand-ink`).
- `laterite` (la terre rouge) marque un temps fort, une seule fois par écran : nouvelle mission, crédit offert. Ce n'est jamais une couleur d'erreur.
- États : `success` (sarcelle), `warning`, `danger`, chacun avec son fond `-soft`. Un état s'affiche toujours avec un mot : la couleur seule ne suffit jamais. `success` est une sarcelle pour rester distincte de `danger` y compris en cas de daltonisme.
- Deux thèmes, « Jour » et « Nuit ». Le thème Nuit n'est pas une inversion : le violet s'éclaircit (`brand` #9a5cff) et prend un texte sombre `on-brand`.

## Typographie

- Trois familles, chacune avec un rôle : **Outfit** (`display`, proche du logotype) pour les titres, **Inter** (`sans`) pour le texte, **IBM Plex Mono** (`mono`) pour les données, chemins, commandes et montants.
- Titres : `display-xl` une fois par écran au maximum (accueil, pages commerciales) ; `display-l` pour le titre d'une mission ; `h1` à `h3` pour la structure.
- Réponses de STELLA : `body-l`. Interface : `body`. Boutons et libellés : `label`. Métadonnées : `caption` en `ink-muted`.
- Tout ce qui est une donnée exacte (chemin de fichier, argument d'outil, montant, preuve) s'écrit en `mono` ou `metric`, en chiffres tabulaires.
- Une ligne de lecture ne dépasse pas 68 caractères. Les titres s'équilibrent (`text-wrap: balance`).

## Espace, formes et profondeur

- Grille de 4 px. Marge intérieure des surfaces : `space-6` ; écart entre étapes : `space-3` ; écart entre sections : `space-8` ; marge latérale minimale de l'écran : `space-4`.
- Rayons : `radius-sm` pour les champs et le code, `radius-md` pour les boutons et les étapes, `radius-lg` pour les surfaces, `radius-pill` pour les pastilles et les agents.
- Une seule surface flotte à la fois avec `shadow-raised` : la barre de commande, ou la carte d'approbation quand elle s'affiche. Tout le reste est plat (`shadow-none`).

## Mouvement

- Sobre et fonctionnel : transitions de 120 ms sur les survols, pulsation lente du point « En cours ». Aucun mouvement décoratif.
- Respectez `prefers-reduced-motion` : la pulsation s'arrête et les transitions disparaissent.

## Interaction et contrôle

- Le focus clavier est toujours visible : anneau plein de 2 px en `focus`, décalé de 2 px.
- Toute action de STELLA sur la machine qui n'est pas en lecture seule passe par un `ApprovalPrompt`. Les arguments s'affichent tels quels, en `mono`.
- Une étape ne s'affiche « Réussie » qu'avec sa preuve vérifiée (`MissionStep`, champ `proof`).

## Iconographie

- Le design system ne fournit pas encore de jeu d'icônes. Utilisez un seul jeu au trait fin (épaisseur 1,5 à 1,8 px, extrémités arrondies) dont la couleur hérite du texte. N'en mélangez jamais deux.
- Pas d'emoji comme icône. Pas d'illustration de personnage.

## Logo

- Le logo est la **plume à trois lames** : `assets/Logos/stella-plume.svg` (vectoriel, pour toutes les tailles). L'image d'origine fournie par Axe Holding fait foi pour le rendu exact des reflets ; elle sert aux icônes de l'application.
- La plume garde ses couleurs propres (dégradé indigo → violet) sur les deux thèmes. Laissez-lui un espace libre égal à la moitié de sa largeur. Ne la recolorez pas, ne la déformez pas, ne la posez pas sur une photo chargée.
- Le nom s'écrit toujours STELLA, en capitales, en `display` à graisse 600, à droite de la plume ou sous elle.
