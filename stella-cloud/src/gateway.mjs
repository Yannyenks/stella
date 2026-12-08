// Passerelle IA de STELLA Cloud : API compatible Anthropic (/v1/messages), facturée en crédits.
//
// Chaque appel : jeton de licence → compte → formule (modèle autorisé ?) → réservation du montant
// maximal (estimation haute × MARKUP) → appel au fournisseur avec la clé d'Axe Holding → règlement
// au prix réel (coût × MARKUP) à partir de l'usage renvoyé. En flux (stream), l'usage est lu au fil
// des événements ; si le client coupe ou si le fournisseur échoue en cours de route, ce qui a déjà
// été consommé est facturé, le reste de la réservation est libéré.
import http from 'node:http';
import { BillingError } from './billing.mjs';
import { PaymentError } from './payments.mjs';
import { planAllowsModel, getPlan } from './plans.mjs';
import { isPriced, providerCost, reservationFor, salePrice, MARKUP } from './pricing.mjs';

const MAX_BODY = 32 * 1024 * 1024;
const FORWARDED_HEADERS = ['anthropic-version', 'anthropic-beta'];

function sendJson(res, status, body) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

/** Erreur au format de l'API Anthropic, pour que les SDK clients l'affichent correctement. */
function sendError(res, status, message, type) {
  const kind =
    type ??
    { 400: 'invalid_request_error', 401: 'authentication_error', 402: 'billing_error', 403: 'permission_error', 404: 'not_found_error' }[status] ??
    'api_error';
  sendJson(res, status, { type: 'error', error: { type: kind, message } });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new BillingError('Requête trop volumineuse', 413));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function tokenOf(req) {
  const key = req.headers['x-api-key'];
  if (typeof key === 'string' && key) return key.trim();
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return '';
}

/** Additionne l'usage lu dans les événements SSE d'Anthropic. */
function usageAccumulator() {
  const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  let buffer = '';
  let seen = false;
  const apply = (u) => {
    if (!u) return;
    seen = true;
    for (const key of Object.keys(usage)) if (typeof u[key] === 'number') usage[key] = u[key];
  };
  return {
    usage,
    get seen() {
      return seen;
    },
    push(text) {
      buffer += text;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line.startsWith('data:')) continue;
        try {
          const event = JSON.parse(line.slice(5));
          if (event.type === 'message_start') apply(event.message?.usage);
          else if (event.type === 'message_delta') apply(event.usage);
        } catch {
          /* ligne partielle ou non JSON : ignorée */
        }
      }
    },
  };
}

export function createGateway({ billing, payments = null, upstreamUrl = 'https://api.anthropic.com', upstreamKey, markup = MARKUP, log = () => {} }) {
  if (!upstreamKey) throw new Error('Clé du fournisseur (ANTHROPIC_API_KEY) manquante');

  async function account(req) {
    return billing.authenticate(tokenOf(req));
  }

  async function messages(req, res) {
    const who = await account(req);
    const raw = await readBody(req);
    let body;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      return sendError(res, 400, 'Corps JSON invalide');
    }
    const model = body?.model;
    if (typeof model !== 'string' || !model) return sendError(res, 400, 'Champ « model » requis');
    if (!isPriced(model)) return sendError(res, 400, `Modèle non disponible sur STELLA Cloud : ${model}`);
    if (!planAllowsModel(who.plan, model)) {
      return sendError(res, 403, `Votre formule ${getPlan(who.plan).label} n'inclut pas ${model}. Passez à une formule supérieure.`);
    }
    const maxTokens = Number(body.max_tokens);
    if (!Number.isInteger(maxTokens) || maxTokens < 1) return sendError(res, 400, 'Champ « max_tokens » requis');

    const reservationId = await billing.reserve(who.id, model, reservationFor(model, raw.length, maxTokens, markup));
    let closed = false;
    const settle = async (usage) => {
      if (closed) return;
      closed = true;
      const costMicro = providerCost(model, usage);
      await billing.settle(reservationId, { model, usage, costMicro, priceMicro: salePrice(costMicro, markup) });
      log(`compte ${who.id} · ${model} · coût ${costMicro} µ$ · prix ${salePrice(costMicro, markup)} µ$`);
    };
    const release = async () => {
      if (closed) return;
      closed = true;
      await billing.release(reservationId);
    };

    const headers = { 'content-type': 'application/json', 'x-api-key': upstreamKey };
    for (const name of FORWARDED_HEADERS) {
      if (req.headers[name]) headers[name] = req.headers[name];
    }
    headers['anthropic-version'] ??= '2023-06-01';

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });

    let upstream;
    try {
      upstream = await fetch(`${upstreamUrl}/v1/messages`, { method: 'POST', headers, body: raw, signal: controller.signal });
    } catch (error) {
      await release();
      return sendError(res, 502, `Fournisseur IA injoignable : ${error.message}`);
    }

    if (!upstream.ok) {
      const text = await upstream.text().catch(() => '');
      await release();
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
      return res.end(text);
    }

    const isStream = (upstream.headers.get('content-type') ?? '').includes('text/event-stream');
    if (!isStream) {
      const text = await upstream.text();
      let usage = null;
      try {
        usage = JSON.parse(text).usage ?? null;
      } catch {
        /* réponse illisible */
      }
      if (usage) await settle(usage);
      else await release();
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(text);
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    const acc = usageAccumulator();
    const decoder = new TextDecoder();
    try {
      for await (const chunk of upstream.body) {
        acc.push(decoder.decode(chunk, { stream: true }));
        if (!res.writableEnded) res.write(chunk);
      }
    } catch {
      /* client parti ou flux coupé : on facture ce qui a été consommé */
    } finally {
      if (acc.seen) await settle(acc.usage);
      else await release();
      if (!res.writableEnded) res.end();
    }
  }

  async function countTokens(req, res) {
    await account(req);
    const raw = await readBody(req);
    const headers = { 'content-type': 'application/json', 'x-api-key': upstreamKey, 'anthropic-version': req.headers['anthropic-version'] ?? '2023-06-01' };
    const upstream = await fetch(`${upstreamUrl}/v1/messages/count_tokens`, { method: 'POST', headers, body: raw });
    res.writeHead(upstream.status, { 'content-type': 'application/json' });
    res.end(await upstream.text());
  }

  async function models(req, res) {
    const who = await account(req);
    const plan = getPlan(who.plan);
    const list = plan.models.includes('*') ? null : plan.models;
    sendJson(res, 200, { data: (list ?? []).map((id) => ({ type: 'model', id, display_name: id })), has_more: false, all: list === null });
  }

  async function accountInfo(req, res) {
    const who = await account(req);
    const balance = await billing.balance(who.id);
    const plan = getPlan(who.plan);
    sendJson(res, 200, { email: who.email, plan: who.plan, planLabel: plan.label, balanceUsd: balance / 1e6, models: plan.models, features: plan.features });
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://local');
    try {
      if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, { ok: true });
      if (payments && (await payments.route(req, res, url, account))) return;
      if (req.method === 'POST' && url.pathname === '/v1/messages') return await messages(req, res);
      if (req.method === 'POST' && url.pathname === '/v1/messages/count_tokens') return await countTokens(req, res);
      if (req.method === 'GET' && url.pathname === '/v1/models') return await models(req, res);
      if (req.method === 'GET' && url.pathname === '/v1/account') return await accountInfo(req, res);
      return sendError(res, 404, 'Route inconnue');
    } catch (error) {
      if (error instanceof BillingError || error?.name === 'PaymentError' || error instanceof PaymentError) {
        return sendError(res, error.status, error.message);
      }
      log(`erreur : ${error.stack ?? error}`);
      return sendError(res, 500, 'Erreur interne de STELLA Cloud');
    }
  }

  return { handle, server: () => http.createServer(handle) };
}
