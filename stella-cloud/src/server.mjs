// Démarre STELLA Cloud (passerelle IA facturée en crédits).
// Variables : STELLA_CLOUD_DB (PostgreSQL), ANTHROPIC_API_KEY (clé d'Axe Holding), PORT (8787).
import { createBilling } from './billing.mjs';
import { createGateway } from './gateway.mjs';
import { createPayments } from './payments.mjs';

const db = process.env.STELLA_CLOUD_DB;
if (!db) {
  console.error('STELLA_CLOUD_DB manquant (ex. postgresql://stella:…@127.0.0.1:5433/stella_cloud)');
  process.exit(1);
}
const billing = createBilling(db);
await billing.migrate();
const env = process.env;
const live = env.STELLA_PAYMENTS_LIVE === 'true';
const payments = createPayments({
  billing,
  log: (line) => console.log(new Date().toISOString(), line),
  config: {
    publicUrl: env.STELLA_CLOUD_PUBLIC_URL || 'http://127.0.0.1:8787',
    paddle: {
      apiUrl: live ? 'https://api.paddle.com' : 'https://sandbox-api.paddle.com',
      apiKey: env.PADDLE_API_KEY,
      webhookSecret: env.PADDLE_WEBHOOK_SECRET,
    },
    cinetpay: {
      apiUrl: live ? 'https://api.cinetpay.co' : 'https://api.cinetpay.net',
      apiKey: env.CINETPAY_API_KEY,
      apiPassword: env.CINETPAY_API_PASSWORD,
    },
    pawapay: { apiUrl: live ? 'https://api.pawapay.io' : 'https://api.sandbox.pawapay.io', token: env.PAWAPAY_API_TOKEN },
    // Unités locales pour 1 $ (à ajuster) : franc CFA (UEMOA et CEMAC), franc guinéen, cedi, shilling, etc.
    localRates: JSON.parse(env.STELLA_LOCAL_RATES || '{"XOF":610,"XAF":610,"GNF":8700,"CDF":2900,"RWF":1450,"UGX":3700,"ZMW":27,"GHS":15,"KES":130,"TZS":2700}'),
  },
});
await payments.migrate();
setInterval(() => payments.reconcile().catch(() => undefined), 5 * 60_000).unref();
const gateway = createGateway({
  billing,
  payments,
  upstreamKey: process.env.ANTHROPIC_API_KEY,
  upstreamUrl: process.env.STELLA_UPSTREAM_URL || 'https://api.anthropic.com',
  log: (line) => console.log(new Date().toISOString(), line),
});
const port = Number(process.env.PORT || 8787);
gateway.server().listen(port, '127.0.0.1', () => console.log(`STELLA Cloud prêt sur http://127.0.0.1:${port}`));
