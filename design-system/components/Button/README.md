# Button

Une action déclenchée par l'utilisateur.

**Le consommateur fournit** `variant` (`primary`, `secondary`, `quiet`, `danger`), `size` (`sm`, `md`), `onClick` et le libellé.

- **Un seul `primary` par zone** : le violet `brand` signale l'action attendue (Approuver, Lancer la mission).
- `danger` est réservé aux actions irréversibles, et son libellé dit ce qui sera détruit (« Supprimer la mission »).
- Les libellés sont des verbes à l'infinitif qui disent exactement ce qui se passe : « Approuver », « Exporter en PDF ». Jamais « OK ».
