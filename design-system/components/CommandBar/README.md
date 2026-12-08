# CommandBar

La barre de commande centrale : l'utilisateur y décrit un résultat, et STELLA planifie et exécute. C'est l'élément le plus important de l'interface, présent une fois par écran.

**Le consommateur fournit** `onSubmit(texte)`, l'agent actif dans `agent` (une `AgentChip`), et éventuellement `hint` (formule, crédits restants).

- Placez-la en bas de l'espace de conversation ou au centre de l'écran d'accueil, sur `surface-000`. Ne la mettez jamais dans une autre surface.
- Le texte d'exemple décrit un **résultat**, pas une commande : « Décrivez le résultat attendu… ».
- Entrée envoie, Maj+Entrée va à la ligne. Le bouton d'envoi reste désactivé tant que le champ est vide.
- Une seule ombre `shadow-raised` dans l'écran : la sienne, ou celle de la carte d'approbation affichée au-dessus.
