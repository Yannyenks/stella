# Metric

Un indicateur chiffré, avec une jauge facultative : crédits restants, coût d'une mission, documents indexés.

**Le consommateur fournit** `label`, `value` (déjà formatée, avec ses séparateurs), `unit`, et éventuellement `ratio` (part restante, de 0 à 1), `lowAt` et `note`.

- Les chiffres s'écrivent en `metric` (mono, tabulaire) : les montants restent alignés d'une ligne à l'autre.
- Formatez comme l'utilisateur lit : « 18,40 $ », « 655 875 FCFA » (espace fine comme séparateur de milliers, virgule décimale).
- La jauge passe en `warning` et la note l'explique sous `lowAt` (15 % par défaut). Elle ne passe jamais en `danger` : manquer de crédits n'est pas une erreur.
