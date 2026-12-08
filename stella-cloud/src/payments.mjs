// Paiements de STELLA Cloud : carte (Paddle) et Mobile Money (CinetPay, pawaPay).
//
// Règle de sécurité : une notification d'opérateur ne crédite jamais un compte à elle seule.
// - Paddle : signature HMAC-SHA256 de l'en-tête Paddle-Signature vérifiée sur le corps brut.
// - pawaPay : le statut est relu avec notre jeton (GET /v2/deposits/{id}), comme le recommande pawaPay.
// - CinetPay : le jeton de notification est comparé, puis le statut relu (GET /v1/payment/{id}).
// Un paiement ne crédite qu'une fois (statut + référence unique dans le registre).
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { getPlan } from './plans.mjs';

const DDL = `
CREATE TABLE IF NOT EXISTS payments (
  id uuid PRIMARY KEY,
  account_id bigint NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('paddle', 'cinetpay', 'pawapay')),
  purpose text NOT NULL,
  amount text NOT NULL,
  currency text NOT NULL,
  credit_micro bigint NOT NULL,
  plan text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed')),
  provider_ref text,
  notify_token text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payments_account ON payments (account_id, created_at);
`;

/** Recharges proposées, en dollars de crédit. */
export const CREDIT_PACKS = { 10: 10, 25: 25, 50: 50, 100: 100, 250: 250 };

export class PaymentError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

async function readRaw(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** Vérifie l'en-tête Paddle-Signature (ts=…;h1=…[;h1=…]) sur le corps brut. */
export function verifyPaddleSignature(header, rawBody, secret, { toleranceSec = 300, now = Date.now() } = {}) {
  if (!header || !secret) return false;
  const parts = header.split(';').map((p) => p.split('='));
  const ts = parts.find(([k]) => k === 'ts')?.[1];
  const signatures = parts.filter(([k]) => k === 'h1').map(([, v]) => v);
  if (!ts || !signatures.length) return false;
  if (Math.abs(now / 1000 - Number(ts)) > toleranceSec) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(`${ts}:${rawBody}`, 'utf8').digest('hex'));
  return signatures.some((sig) => {
    const given = Buffer.from(sig);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/**
 * @param {object} options
 * @param {ReturnType<import('./billing.mjs').createBilling>} options.billing
 * @param {object} options.config  publicUrl, paddle {apiUrl, apiKey, webhookSecret}, cinetpay {apiUrl, apiKey, apiPassword},
 *                                  pawapay {apiUrl, token}, localRates {XOF: 600, ...} (unités locales pour 1 $)
 */
export function createPayments({ billing, config, fetchImpl = fetch, log = () => {} }) {
  const db = billing.pool;
  let cinetpayToken = null;

  async function migrate() {
    await db.query(DDL);
  }

  /** Montant et crédit d'un achat : recharge (`credits:25`) ou abonnement (`plan:business`). */
  function quote(purpose) {
    const [kind, value] = String(purpose).split(':');
    if (kind === 'credits' && CREDIT_PACKS[value]) return { usd: CREDIT_PACKS[value], creditUsd: CREDIT_PACKS[value], plan: null };
    if (kind === 'plan') {
      const plan = getPlan(value);
      if (!plan.priceUsd) throw new PaymentError('Cette formule est sur devis : contactez Axe Holding.');
      return { usd: plan.priceUsd, creditUsd: plan.includedCreditUsd, plan: value };
    }
    throw new PaymentError(`Achat inconnu : ${purpose}`);
  }

  function localAmount(usd, currency) {
    const rate = config.localRates?.[currency];
    if (!rate) throw new PaymentError(`Devise non prise en charge : ${currency}`);
    // Mobile Money : montants entiers, arrondis au multiple de 5 supérieur.
    return String(Math.ceil((usd * rate) / 5) * 5);
  }

  async function cinetpayAuth(force = false) {
    if (cinetpayToken && !force) return cinetpayToken;
    const r = await fetchImpl(`${config.cinetpay.apiUrl}/v1/oauth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: config.cinetpay.apiKey, api_password: config.cinetpay.apiPassword }),
    });
    if (!r.ok) throw new PaymentError('Connexion à CinetPay impossible', 502);
    cinetpayToken = (await r.json()).access_token;
    return cinetpayToken;
  }

  async function cinetpayCall(path, init = {}) {
    for (const force of [false, true]) {
      const token = await cinetpayAuth(force);
      const r = await fetchImpl(`${config.cinetpay.apiUrl}${path}`, {
        ...init,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
      });
      const body = await r.json().catch(() => ({}));
      if (r.status === 401 || ['EXPIRED_TOKEN', 'INVALID_TOKEN'].includes(body?.status)) continue;
      return { ok: r.ok, body };
    }
    throw new PaymentError('Jeton CinetPay refusé', 502);
  }

  /** Crée le paiement et renvoie l'adresse de la page de paiement de l'opérateur. */
  async function start({ account, provider, purpose, currency, phone, country, customer = {} }) {
    const { usd, creditUsd, plan } = quote(purpose);
    const id = randomUUID();
    const returnUrl = `${config.publicUrl}/paiement/retour?id=${id}`;
    let amount, cur, url, providerRef, notifyToken;

    if (provider === 'paddle') {
      cur = 'USD';
      amount = String(Math.round(usd * 100));
      const r = await fetchImpl(`${config.paddle.apiUrl}/transactions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${config.paddle.apiKey}`, 'content-type': 'application/json', 'Paddle-Version': '1' },
        body: JSON.stringify({
          items: [{
            quantity: 1,
            price: {
              description: `STELLA ${purpose}`,
              name: plan ? `STELLA ${getPlan(plan).label}` : `Crédits STELLA ${usd} $`,
              unit_price: { amount, currency_code: 'USD' },
              billing_cycle: null,
              product: { name: plan ? `Formule ${getPlan(plan).label}` : 'Crédits STELLA', tax_category: 'saas' },
            },
          }],
          currency_code: 'USD',
          custom_data: { payment_id: id, account_id: String(account.id) },
        }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new PaymentError(`Paddle a refusé la création du paiement : ${body?.error?.detail ?? r.status}`, 502);
      providerRef = body.data.id;
      url = body.data.checkout?.url;
    } else if (provider === 'pawapay') {
      cur = currency;
      amount = localAmount(usd, currency);
      const r = await fetchImpl(`${config.pawapay.apiUrl}/v2/paymentpage`, {
        method: 'POST',
        headers: { authorization: `Bearer ${config.pawapay.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          depositId: id,
          returnUrl,
          customerMessage: 'STELLA',
          amountDetails: { amount, currency },
          ...(phone ? { phoneNumber: String(phone).replace(/\D/g, '') } : {}),
          ...(country ? { country } : {}),
          language: 'FR',
          reason: plan ? `Formule STELLA ${getPlan(plan).label}` : `Credits STELLA ${usd} USD`,
          metadata: [{ paymentId: id }, { accountId: String(account.id) }],
        }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || !body.redirectUrl) {
        throw new PaymentError(`pawaPay a refusé le paiement : ${body?.failureReason?.failureMessage ?? r.status}`, 502);
      }
      providerRef = id;
      url = body.redirectUrl;
    } else if (provider === 'cinetpay') {
      cur = currency;
      amount = localAmount(usd, currency);
      const { ok, body } = await cinetpayCall('/v1/payment', {
        method: 'POST',
        body: JSON.stringify({
          currency,
          merchant_transaction_id: id,
          amount: Number(amount),
          lang: 'fr',
          designation: plan ? `Formule STELLA ${getPlan(plan).label}` : `Crédits STELLA ${usd} $`,
          client_email: account.email,
          client_first_name: customer.firstName || 'Client',
          client_last_name: customer.lastName || 'STELLA',
          ...(phone ? { client_phone_number: phone } : {}),
          success_url: returnUrl,
          failed_url: returnUrl,
          notify_url: `${config.publicUrl}/webhooks/cinetpay`,
          channel: 'PUSH',
          direct_pay: false,
        }),
      });
      if (!ok || !body.payment_url) throw new PaymentError(`CinetPay a refusé le paiement : ${body?.message ?? body?.status ?? 'erreur'}`, 502);
      providerRef = body.transaction_id ?? null;
      notifyToken = body.notify_token ?? null;
      url = body.payment_url;
    } else {
      throw new PaymentError(`Moyen de paiement inconnu : ${provider}`);
    }

    await db.query(
      `INSERT INTO payments (id, account_id, provider, purpose, amount, currency, credit_micro, plan, provider_ref, notify_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [id, account.id, provider, purpose, amount, cur, Math.round(creditUsd * 1e6), plan, providerRef, notifyToken],
    );
    log(`paiement ${id} créé · ${provider} · ${amount} ${cur} · compte ${account.id}`);
    return { paymentId: id, url, amount, currency: cur };
  }

  /** Clôture un paiement confirmé : crédit (une seule fois) et, pour un abonnement, changement de formule. */
  async function complete(paymentId, providerRef) {
    const { rows } = await db.query(
      `UPDATE payments SET status = 'completed', updated_at = now(), provider_ref = COALESCE($2, provider_ref)
       WHERE id = $1 AND status <> 'completed' RETURNING *`,
      [paymentId, providerRef ?? null],
    );
    const p = rows[0];
    if (!p) return false;
    const accountId = Number(p.account_id);
    if (p.plan) await billing.setPlan(accountId, p.plan);
    await billing.credit(accountId, Number(p.credit_micro), { kind: 'purchase', reference: `${p.provider}:${p.id}` });
    log(`paiement ${p.id} confirmé · ${Number(p.credit_micro) / 1e6} $ crédités au compte ${accountId}`);
    return true;
  }

  async function fail(paymentId) {
    await db.query("UPDATE payments SET status = 'failed', updated_at = now() WHERE id = $1 AND status = 'pending'", [paymentId]);
  }

  async function find(id) {
    if (!/^[0-9a-f-]{36}$/i.test(String(id))) return null;
    const { rows } = await db.query('SELECT * FROM payments WHERE id = $1', [id]);
    return rows[0] ?? null;
  }

  async function paddleWebhook(req, res) {
    const raw = await readRaw(req);
    if (!verifyPaddleSignature(req.headers['paddle-signature'], raw, config.paddle.webhookSecret)) {
      return json(res, 401, { message: 'Signature Paddle invalide' });
    }
    const event = JSON.parse(raw);
    if (event.event_type === 'transaction.completed') {
      const payment = await find(event.data?.custom_data?.payment_id);
      const paid = Number(event.data?.details?.totals?.subtotal ?? 0);
      if (payment && payment.provider === 'paddle' && event.data.currency_code === 'USD' && paid >= Number(payment.amount)) {
        await complete(payment.id, event.data.id);
      } else {
        log(`Paddle : transaction ${event.data?.id} ignorée (paiement inconnu ou montant différent)`);
      }
    }
    json(res, 200, { ok: true });
  }

  /** Relit un dépôt pawaPay avec notre jeton et clôture le paiement selon le statut réel. */
  async function confirmPawapay(paymentId) {
    const payment = await find(paymentId);
    if (!payment || payment.provider !== 'pawapay') return null;
    const r = await fetchImpl(`${config.pawapay.apiUrl}/v2/deposits/${payment.id}`, {
      headers: { authorization: `Bearer ${config.pawapay.token}` },
    });
    const body = await r.json().catch(() => ({}));
    const deposit = body?.status === 'FOUND' ? body.data : null;
    if (!deposit) return payment.status;
    if (deposit.status === 'COMPLETED' && deposit.currency === payment.currency && Number(deposit.amount) >= Number(payment.amount)) {
      await complete(payment.id, deposit.providerTransactionId ?? payment.id);
      return 'completed';
    }
    if (deposit.status === 'FAILED') await fail(payment.id);
    return deposit.status === 'FAILED' ? 'failed' : 'pending';
  }

  async function pawapayWebhook(req, res) {
    const body = JSON.parse((await readRaw(req)) || '{}');
    if (body.depositId) await confirmPawapay(body.depositId);
    json(res, 200, { ok: true });
  }

  async function confirmCinetpay(paymentId) {
    const payment = await find(paymentId);
    if (!payment || payment.provider !== 'cinetpay') return null;
    const { body } = await cinetpayCall(`/v1/payment/${payment.id}`, { method: 'GET' });
    if (body?.status === 'SUCCESS' || body?.code === 100) {
      await complete(payment.id, body.transaction_id);
      return 'completed';
    }
    if (['FAILED', 'INSUFFICIENT_BALANCE', 'EXPIRED'].includes(body?.status)) {
      await fail(payment.id);
      return 'failed';
    }
    return 'pending';
  }

  async function cinetpayWebhook(req, res) {
    const raw = await readRaw(req);
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      body = Object.fromEntries(new URLSearchParams(raw));
    }
    const payment = await find(body.merchant_transaction_id);
    if (payment?.notify_token) {
      const given = Buffer.from(String(body.notify_token ?? ''));
      const expected = Buffer.from(payment.notify_token);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return json(res, 401, { message: 'Jeton de notification CinetPay invalide' });
      }
    }
    if (payment) await confirmCinetpay(payment.id);
    json(res, 200, { ok: true });
  }

  /** Statut vu par le client ; relance la vérification auprès de l'opérateur si le paiement est en attente. */
  async function status(account, id) {
    let payment = await find(id);
    if (!payment || Number(payment.account_id) !== account.id) throw new PaymentError('Paiement introuvable', 404);
    if (payment.status === 'pending') {
      if (payment.provider === 'pawapay') await confirmPawapay(id);
      if (payment.provider === 'cinetpay') await confirmCinetpay(id);
      payment = await find(id);
    }
    return { paymentId: id, status: payment.status, amount: payment.amount, currency: payment.currency, purpose: payment.purpose };
  }

  /** Routes HTTP ; renvoie vrai si la requête a été traitée ici. */
  async function route(req, res, url, authenticate) {
    if (req.method === 'POST' && url.pathname === '/webhooks/paddle') {
      await paddleWebhook(req, res);
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/webhooks/pawapay') {
      await pawapayWebhook(req, res);
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/webhooks/cinetpay') {
      await cinetpayWebhook(req, res);
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/v1/payments') {
      const account = await authenticate(req);
      const body = JSON.parse((await readRaw(req)) || '{}');
      json(res, 201, await start({ account, ...body }));
      return true;
    }
    const m = url.pathname.match(/^\/v1\/payments\/([0-9a-f-]{36})$/i);
    if (req.method === 'GET' && m) {
      json(res, 200, await status(await authenticate(req), m[1]));
      return true;
    }
    return false;
  }

  /** Rattrapage : revérifie les paiements Mobile Money restés en attente (notification perdue). */
  async function reconcile() {
    const { rows } = await db.query(
      `SELECT id, provider FROM payments WHERE status = 'pending' AND provider IN ('pawapay', 'cinetpay')
         AND created_at < now() - interval '2 minutes' AND created_at > now() - interval '2 days'`,
    );
    for (const { id, provider } of rows) {
      try {
        if (provider === 'pawapay') await confirmPawapay(id);
        else await confirmCinetpay(id);
      } catch (error) {
        log(`rattrapage du paiement ${id} : ${error.message}`);
      }
    }
    return rows.length;
  }

  return { migrate, start, complete, status, route, confirmPawapay, confirmCinetpay, quote, reconcile };
}
