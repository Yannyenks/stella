import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { freshBilling } from './helpers.mjs';
import { createGateway } from '../src/gateway.mjs';
import { createPayments, verifyPaddleSignature } from '../src/payments.mjs';

let billing, payments, gateway, fake, base, token, accountId;
const deposits = new Map(); // état côté « pawaPay »
const cinet = new Map(); // état côté « CinetPay »
const SECRET = 'pdl_ntfset_test';
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)));

before(async () => {
  billing = await freshBilling();
  await billing.pool.query('DROP TABLE IF EXISTS payments CASCADE');
  // Faux opérateurs (Paddle, pawaPay, CinetPay) sur un même serveur.
  fake = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const send = (status, j) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(j));
    };
    if (req.url === '/transactions') return send(201, { data: { id: 'txn_01test', checkout: { url: 'https://pay.paddle.test/?_ptxn=txn_01test' } } });
    if (req.url === '/v2/paymentpage') {
      deposits.set(body.depositId, { status: 'ACCEPTED', amount: body.amountDetails.amount, currency: body.amountDetails.currency });
      return send(200, { redirectUrl: 'https://paywith.pawapay.test/?token=x' });
    }
    if (req.url.startsWith('/v2/deposits/')) {
      const d = deposits.get(req.url.split('/').pop());
      return send(200, d ? { status: 'FOUND', data: { depositId: req.url.split('/').pop(), ...d } } : { status: 'NOT_FOUND' });
    }
    if (req.url === '/v1/oauth/login') return send(200, { access_token: 'tok' });
    if (req.url === '/v1/payment' && req.method === 'POST') {
      cinet.set(body.merchant_transaction_id, 'PENDING');
      return send(200, { payment_url: 'https://secure.cinetpay.test/x', payment_token: 'pt', notify_token: 'nt-secret', transaction_id: 'cp-1' });
    }
    if (req.url.startsWith('/v1/payment/')) {
      const id = req.url.split('/').pop();
      return send(200, { status: cinet.get(id) ?? 'PENDING', code: cinet.get(id) === 'SUCCESS' ? 100 : 0, merchant_transaction_id: id, transaction_id: 'cp-1' });
    }
    send(404, {});
  });
  const fakeUrl = await listen(fake);
  payments = createPayments({
    billing,
    config: {
      publicUrl: 'http://stella.test',
      paddle: { apiUrl: fakeUrl, apiKey: 'k', webhookSecret: SECRET },
      cinetpay: { apiUrl: fakeUrl, apiKey: 'sk_test', apiPassword: 'p' },
      pawapay: { apiUrl: fakeUrl, token: 't' },
      localRates: { XOF: 610, ZMW: 27 },
    },
  });
  await payments.migrate();
  gateway = createGateway({ billing, payments, upstreamKey: 'x' }).server();
  base = await listen(gateway);
  accountId = await billing.createAccount({ email: 'payeur@exemple.com' });
  token = await billing.issueToken(accountId);
});
after(async () => {
  gateway.close();
  fake.close();
  await billing.close();
});

const startPayment = (body) =>
  fetch(`${base}/v1/payments`, { method: 'POST', headers: { 'x-api-key': token, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
const paddleEvent = (paymentId, subtotal = '2500', secret = SECRET, ts = Math.floor(Date.now() / 1000)) => {
  const raw = JSON.stringify({ event_type: 'transaction.completed', data: { id: 'txn_01test', currency_code: 'USD', custom_data: { payment_id: paymentId }, details: { totals: { subtotal } } } });
  const h1 = createHmac('sha256', secret).update(`${ts}:${raw}`).digest('hex');
  return fetch(`${base}/webhooks/paddle`, { method: 'POST', headers: { 'paddle-signature': `ts=${ts};h1=${h1}` }, body: raw });
};

test('signature Paddle : valide, fausse clé, horodatage trop ancien', () => {
  const ts = Math.floor(Date.now() / 1000);
  const h1 = createHmac('sha256', SECRET).update(`${ts}:{}`).digest('hex');
  assert.equal(verifyPaddleSignature(`ts=${ts};h1=${h1}`, '{}', SECRET), true);
  assert.equal(verifyPaddleSignature(`ts=${ts};h1=${h1}`, '{"a":1}', SECRET), false);
  assert.equal(verifyPaddleSignature(`ts=${ts - 3600};h1=${h1}`, '{}', SECRET), false);
});

test('carte (Paddle) : crédité une seule fois, uniquement avec une signature valide', async () => {
  const p = await startPayment({ provider: 'paddle', purpose: 'credits:25' });
  assert.match(p.url, /_ptxn=/);
  assert.equal((await paddleEvent(p.paymentId, '2500', 'fausse-cle')).status, 401);
  assert.equal(await billing.balance(accountId), 0);
  assert.equal((await paddleEvent(p.paymentId)).status, 200);
  assert.equal((await paddleEvent(p.paymentId)).status, 200);
  assert.equal(await billing.balance(accountId), 25_000_000);
});

test('carte (Paddle) : un montant payé inférieur ne crédite rien', async () => {
  const before = await billing.balance(accountId);
  const p = await startPayment({ provider: 'paddle', purpose: 'credits:50' });
  await paddleEvent(p.paymentId, '100');
  assert.equal(await billing.balance(accountId), before);
});

test("Mobile Money (pawaPay) : une notification seule ne crédite pas, le statut réel oui", async () => {
  const before = await billing.balance(accountId);
  const p = await startPayment({ provider: 'pawapay', purpose: 'credits:10', currency: 'ZMW', phone: '+260 763 456 789' });
  assert.equal(p.amount, '270');
  // Notification forgée « COMPLETED » alors que le dépôt n'est pas terminé chez pawaPay.
  await fetch(`${base}/webhooks/pawapay`, { method: 'POST', body: JSON.stringify({ depositId: p.paymentId, status: 'COMPLETED' }) });
  assert.equal(await billing.balance(accountId), before);
  deposits.get(p.paymentId).status = 'COMPLETED';
  await fetch(`${base}/webhooks/pawapay`, { method: 'POST', body: JSON.stringify({ depositId: p.paymentId }) });
  assert.equal(await billing.balance(accountId), before + 10_000_000);
});

test('Mobile Money (CinetPay) : jeton de notification exigé, abonnement appliqué', async () => {
  const before = await billing.balance(accountId);
  const p = await startPayment({ provider: 'cinetpay', purpose: 'plan:business', currency: 'XOF' });
  assert.equal(p.amount, '18300');
  cinet.set(p.paymentId, 'SUCCESS');
  const forged = await fetch(`${base}/webhooks/cinetpay`, { method: 'POST', body: JSON.stringify({ merchant_transaction_id: p.paymentId, notify_token: 'faux' }) });
  assert.equal(forged.status, 401);
  assert.equal(await billing.balance(accountId), before);
  await fetch(`${base}/webhooks/cinetpay`, { method: 'POST', body: JSON.stringify({ merchant_transaction_id: p.paymentId, notify_token: 'nt-secret' }) });
  assert.equal(await billing.balance(accountId), before + 30_000_000);
  const account = await billing.authenticate(token);
  assert.equal(account.plan, 'business');
});

test('statut du paiement : visible par son propriétaire seulement', async () => {
  const p = await startPayment({ provider: 'pawapay', purpose: 'credits:10', currency: 'ZMW' });
  const mine = await fetch(`${base}/v1/payments/${p.paymentId}`, { headers: { 'x-api-key': token } });
  assert.equal((await mine.json()).status, 'pending');
  const other = await billing.createAccount({ email: 'autre@exemple.com' });
  const otherToken = await billing.issueToken(other);
  const theirs = await fetch(`${base}/v1/payments/${p.paymentId}`, { headers: { 'x-api-key': otherToken } });
  assert.equal(theirs.status, 404);
});
