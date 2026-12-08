import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { freshBilling } from './helpers.mjs';
import { createGateway } from '../src/gateway.mjs';

let billing, gateway, upstream, base, token, accountId;
const seen = [];
const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const sse = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

before(async () => {
  billing = await freshBilling();
  // Faux fournisseur : réponse simple, flux SSE, ou erreur selon le message.
  upstream = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    seen.push({ key: req.headers['x-api-key'], body });
    if (body.messages?.[0]?.content === 'panne') {
      res.writeHead(529, { 'content-type': 'application/json' });
      return res.end('{"type":"error","error":{"type":"overloaded_error","message":"surcharge"}}');
    }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse({ type: 'message_start', message: { usage: { input_tokens: 2000, output_tokens: 1 } } }));
      res.write(sse({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Bonjour' } }));
      res.write(sse({ type: 'message_delta', usage: { output_tokens: 1000 } }));
      return res.end(sse({ type: 'message_stop' }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000, output_tokens: 500 } }));
  });
  const upstreamUrl = await listen(upstream);
  gateway = createGateway({ billing, upstreamUrl, upstreamKey: 'cle-axe-holding' }).server();
  base = await listen(gateway);
  accountId = await billing.createAccount({ email: 'client@exemple.com', plan: 'starter' });
  await billing.credit(accountId, 1_000_000);
  token = await billing.issueToken(accountId);
});
after(async () => {
  gateway.close();
  upstream.close();
  await billing.close();
});

const post = (body, key = token) =>
  fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: JSON.stringify(body),
  });

test('refuse un jeton invalide, au format Anthropic', async () => {
  const r = await post({ model: 'claude-sonnet-5-5', max_tokens: 10, messages: [] }, 'stl_faux');
  assert.equal(r.status, 401);
  assert.equal((await r.json()).error.type, 'authentication_error');
});

test('refuse un modèle hors formule', async () => {
  const r = await post({ model: 'claude-opus-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r.status, 403);
  assert.match((await r.json()).error.message, /Starter/);
});

test("appel simple : clé d'Axe Holding en amont, débit au coût ×4", async () => {
  const before = await billing.balance(accountId);
  const r = await post({ model: 'claude-sonnet-5-5', max_tokens: 1024, messages: [{ role: 'user', content: 'Bonjour' }] });
  assert.equal(r.status, 200);
  assert.equal(seen.at(-1).key, 'cle-axe-holding');
  assert.equal(before - (await billing.balance(accountId)), (2000 + 5000) * 4);
});

test("flux : relaie les événements et facture l'usage final", async () => {
  const before = await billing.balance(accountId);
  const r = await post({ model: 'claude-haiku-5-5', max_tokens: 2000, stream: true, messages: [{ role: 'user', content: 'Bonjour' }] });
  assert.match(await r.text(), /Bonjour/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(before - (await billing.balance(accountId)), (200 + 500) * 4);
});

test("erreur du fournisseur : rien n'est débité", async () => {
  const before = await billing.balance(accountId);
  const r = await post({ model: 'claude-haiku-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'panne' }] });
  assert.equal(r.status, 529);
  assert.equal(await billing.balance(accountId), before);
});

test('crédits insuffisants : 402 sans appel au fournisseur', async () => {
  const poor = await billing.createAccount({ email: 'pauvre@exemple.com' });
  const t = await billing.issueToken(poor);
  const calls = seen.length;
  const r = await post({ model: 'claude-sonnet-5-5', max_tokens: 4000, messages: [{ role: 'user', content: 'x' }] }, t);
  assert.equal(r.status, 402);
  assert.match((await r.json()).error.message, /Crédits insuffisants/);
  assert.equal(seen.length, calls);
});

test('compte : solde et formule', async () => {
  const r = await fetch(`${base}/v1/account`, { headers: { authorization: `Bearer ${token}` } });
  const j = await r.json();
  assert.equal(j.plan, 'starter');
  assert.ok(j.balanceUsd > 0);
});
