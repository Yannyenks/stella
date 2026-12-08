# STELLA Cloud

Comptes, formules, crédits, passerelle IA et paiements de STELLA (Axe Holding).

## Démarrer

```bash
STELLA_CLOUD_DB=postgresql://stella:…@127.0.0.1:5433/stella_cloud \
ANTHROPIC_API_KEY=… \
STELLA_CLOUD_PUBLIC_URL=https://cloud.stella.example \
node src/server.mjs            # http://127.0.0.1:8787
npm test                       # 18 tests (base stella_cloud_test)
```

## Passerelle IA (compatible API Claude)

| Route | Rôle |
|---|---|
| `POST /v1/messages` | Appel au modèle, réponse simple ou en flux. Jeton de licence `stl_…` dans `x-api-key` ou `Authorization: Bearer`. |
| `POST /v1/messages/count_tokens` | Comptage des jetons (gratuit). |
| `GET /v1/models` | Modèles inclus dans la formule. |
| `GET /v1/account` | Formule, solde, droits. |

Chaque appel réserve le montant maximal, puis débite le coût réel × 4 (`MARKUP` dans `src/pricing.mjs`). Un échec du fournisseur ne coûte rien ; un flux coupé facture ce qui a été consommé.

## Paiements

| Route | Rôle |
|---|---|
| `POST /v1/payments` | `{ "provider": "paddle" \| "cinetpay" \| "pawapay", "purpose": "credits:25" \| "plan:business", "currency": "XOF", "phone": "…" }` → `{ paymentId, url }` (page de paiement de l'opérateur). |
| `GET /v1/payments/{id}` | Statut (revérifié auprès de l'opérateur s'il est en attente). |
| `POST /webhooks/paddle` | Signature `Paddle-Signature` (HMAC-SHA256) obligatoire. |
| `POST /webhooks/pawapay` | Le statut est relu chez pawaPay avec notre jeton avant tout crédit. |
| `POST /webhooks/cinetpay` | Jeton de notification comparé, puis statut relu chez CinetPay. |

Un paiement ne crédite qu'une seule fois. Les paiements Mobile Money en attente sont revérifiés toutes les 5 minutes.

Variables : `STELLA_PAYMENTS_LIVE=true` (sinon bacs à sable), `PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET`, `CINETPAY_API_KEY`, `CINETPAY_API_PASSWORD`, `PAWAPAY_API_TOKEN`, `STELLA_LOCAL_RATES` (unités locales pour 1 $, ex. `{"XOF":610}` — taux indicatifs à ajuster).

## Administration

```bash
node src/admin.mjs compte client@exemple.com business "Nom"
node src/admin.mjs jeton client@exemple.com "Poste de Fatou"
node src/admin.mjs crediter client@exemple.com 25 virement-2026-12-07
node src/admin.mjs solde client@exemple.com
node src/admin.mjs rapport
```

## À vérifier avant la mise en vente

- Tarifs des modèles dans `src/pricing.mjs` (relevés en octobre 2026).
- Taux de change de `STELLA_LOCAL_RATES`.
- CinetPay : nouvelle API REST (2026, `api.cinetpay.co`) ; valider en bac à sable le nom exact du jeton de notification et des statuts.
- pawaPay : activer les notifications signées dans le tableau de bord (la passerelle revérifie déjà le statut).
