# MissionStep

Une étape du plan d'une mission, avec son numéro, son spécialiste, son état et la preuve qui l'a validée. Elle reflète fidèlement le moteur de missions.

**Le consommateur fournit** `position`, `title`, `status` (états du moteur : `planifiee`, `en_cours`, `bloquee`, `reussie`, `echouee`, `annulee`), `agent`, `attempts` et `proof`.

- Empilez les étapes dans l'ordre du plan, avec `space-3` d'écart. Le numéro est la position réelle dans le plan : il porte une information.
- N'affichez `proof` que pour une preuve **vérifiée**. Une étape ne passe jamais « Réussie » sans preuve.
- L'agent s'écrit par son nom de spécialiste (Comptable, Analyste…), jamais par un identifiant technique.
