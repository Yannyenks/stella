# ApprovalPrompt

La demande d'approbation d'une action de STELLA sur la machine (commande, clic, envoi). C'est le point de contrôle humain : elle doit être lisible d'un coup d'œil.

**Le consommateur fournit** `title` (l'action en langage courant), `tool` (serveur · outil), `args` (les arguments exacts, sans les modifier), `consequence`, `risk`, ainsi que `onApprove`, `onAlways` et `onReject`.

- Le titre décrit l'action telle que l'utilisateur la comprend (« Exécuter un script Python »), pas le nom technique de l'outil.
- `args` montre exactement ce qui sera exécuté : jamais de résumé à la place.
- `risk: 'high'` pour une action irréversible (suppression, envoi, paiement) : la conséquence passe alors en `danger` et `allowAlways` vaut `false`.
- Une seule carte d'approbation visible à la fois.
