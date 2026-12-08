# StatusBadge

L'état d'une mission ou d'une étape, en un mot accompagné d'un point de couleur. La couleur n'est jamais le seul indicateur : le mot est toujours présent.

**Le consommateur fournit** `status`, et éventuellement `children` pour remplacer le libellé (« En attente de vous »).

- Utilisez exclusivement les six états du moteur de missions, avec leurs libellés : Planifiée, En cours, Bloquée, Réussie, Échouée, Annulée.
- `success` est une sarcelle, et non un vert, pour rester distincte de `danger` y compris pour les personnes daltoniennes.
- Le point « En cours » pulse doucement ; il reste fixe si l'utilisateur a demandé de réduire les animations.
