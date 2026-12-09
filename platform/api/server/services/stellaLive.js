const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { logger } = require('@librechat/data-schemas');

/**
 * STELLA Constellation : canal en direct du tableau de bord (WebSocket).
 *
 * - Texte : événements de stella-core (actions, demandes d'accord, branches, arrêt d'urgence),
 *   poussés dès qu'ils arrivent, à la place des interrogations périodiques.
 * - Binaire : images des fenêtres suivies (4 octets d'identifiant de fenêtre, puis le JPEG),
 *   envoyées seulement quand l'image change ; jusqu'à 30 images/s pour la vue Focus.
 *
 * Authentification : un ticket à usage unique, valable 30 secondes, obtenu par une route protégée
 * par la session (le navigateur ne peut pas envoyer d'en-tête d'autorisation sur un WebSocket).
 */
const PATH = '/api/stella/live';
const TICKET_TTL_MS = 30_000;
const MAX_WATCHED = 12;
const tickets = new Map();
const clients = new Set();

/**
 * Envoie un message texte aux tableaux de bord ouverts (orbe vocal, validations…), éventuellement
 * filtrés (`only(viewer)`). Renvoie le nombre de destinataires.
 */
function publish(type, data, only = () => true) {
  const message = JSON.stringify({ type, ...data });
  let sent = 0;
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN && ws.viewer && only(ws.viewer)) {
      ws.send(message);
      sent++;
    }
  }
  return sent;
}

function issueTicket(userId, admin = false) {
  const ticket = crypto.randomBytes(24).toString('base64url');
  tickets.set(ticket, { userId, admin: Boolean(admin), expires: Date.now() + TICKET_TTL_MS });
  for (const [key, value] of tickets) if (value.expires < Date.now()) tickets.delete(key);
  return ticket;
}

function redeem(ticket) {
  const entry = ticket && tickets.get(ticket);
  if (!entry) return null;
  tickets.delete(ticket);
  return entry.expires >= Date.now() ? entry : null;
}

/**
 * Branche le canal sur le serveur HTTP. `getCore` renvoie le client stella-core (ou null).
 * `canSee(viewer, event)` et `canWatch(viewer, window)` limitent chacun à ses propres agents.
 */
function attachLive(server, getCore, { canSee = () => true, canWatch = async () => true } = {}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  let unsubscribe = null;
  let retry = null;

  const broadcast = (event) => {
    const message = JSON.stringify(event);
    for (const ws of clients) {
      if (ws.readyState !== ws.OPEN) continue;
      let visible = false;
      try {
        visible = canSee(ws.viewer, event);
      } catch {
        visible = false;
      }
      if (visible) ws.send(message);
    }
  };

  // Un seul abonnement aux événements du core, partagé par tous les tableaux de bord ouverts.
  function follow() {
    const core = getCore();
    if (!core || unsubscribe || !clients.size) return;
    core
      .events((event) => broadcast({ type: 'event', kind: event.kind, at: Number(event.atMs), data: safeJson(event.json) }))
      .then((stop) => {
        unsubscribe = stop;
      })
      .catch(() => {
        unsubscribe = null;
        retry = retry ?? setTimeout(() => ((retry = null), follow()), 3000);
        retry.unref?.();
      });
  }

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== PATH) return;
    const entry = redeem(url.searchParams.get('ticket'));
    if (!entry) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.viewer = { userId: entry.userId, admin: entry.admin };
      clients.add(ws);
      follow();
      serve(ws, getCore, canWatch);
      ws.on('close', () => {
        clients.delete(ws);
        if (!clients.size && unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
      });
    });
  });
  logger.info('[STELLA] canal en direct de Constellation prêt');
}

function safeJson(text) {
  try {
    return JSON.parse(text || '{}');
  } catch {
    return {};
  }
}

/** Images des fenêtres suivies par un tableau de bord. */
function serve(ws, getCore, canWatch) {
  const watched = new Map(); // fenêtre → { width, interval, timer, busy }

  const stop = (window) => {
    const w = watched.get(window);
    if (w) clearTimeout(w.timer);
    watched.delete(window);
  };

  const tick = async (window) => {
    const w = watched.get(window);
    const core = getCore();
    if (!w || !core || ws.readyState !== ws.OPEN) return;
    // Contre-pression : si le navigateur n'a pas encore reçu l'image précédente, on saute celle-ci.
    if (ws.bufferedAmount < 2 * 1024 * 1024) {
      try {
        const frame = await core.capture(window, w.width);
        if (frame.changed && frame.jpeg?.length && ws.readyState === ws.OPEN) {
          const header = Buffer.alloc(4);
          header.writeUInt32BE(window >>> 0);
          ws.send(Buffer.concat([header, Buffer.from(frame.jpeg)]), { binary: true });
        }
      } catch (error) {
        ws.send(JSON.stringify({ type: 'frame_error', window, message: error.message }));
        return stop(window);
      }
    }
    if (watched.has(window)) w.timer = setTimeout(() => tick(window), w.interval);
  };

  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    const msg = safeJson(raw.toString());
    const window = Number(msg.window);
    if (!Number.isSafeInteger(window) || window <= 0) return;
    if (msg.type === 'watch') {
      const width = Math.min(Math.max(Number(msg.width) || 480, 160), 1920);
      const fps = Math.min(Math.max(Number(msg.fps) || 5, 1), 30);
      const existing = watched.get(window);
      if (existing) {
        Object.assign(existing, { width, interval: Math.round(1000 / fps) });
        return;
      }
      if (watched.size >= MAX_WATCHED) return;
      // Seulement les fenêtres de ses propres agents.
      watched.set(window, { width, interval: Math.round(1000 / fps), timer: null, pending: true });
      Promise.resolve(canWatch(ws.viewer, window))
        .catch(() => false)
        .then((ok) => {
          const w = watched.get(window);
          if (!w) return;
          if (!ok) {
            watched.delete(window);
            ws.send(JSON.stringify({ type: 'frame_error', window, message: 'Fenêtre hors de vos agents.' }));
            return;
          }
          w.pending = false;
          tick(window);
        });
    } else if (msg.type === 'unwatch') {
      stop(window);
    }
  });
  ws.on('close', () => [...watched.keys()].forEach(stop));
}

module.exports = { attachLive, issueTicket, redeem, publish, PATH };
