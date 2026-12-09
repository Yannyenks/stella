// Phase 6 : canal en direct du tableau de bord. Ticket à usage unique ; événements du core poussés
// à tous les tableaux de bord ; images d'une fenêtre envoyées seulement quand elles changent.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');

const platform = path.join(__dirname, '..', '..', 'platform');
const WebSocket = require(require.resolve('ws', { paths: [path.join(platform, 'api')] }));
const { attachLive, issueTicket } = require(path.join(platform, 'api', 'server', 'services', 'stellaLive.js'));

/** stella-core simulé : flux d'événements et captures (une image change sur deux). */
function fakeCore() {
  const listeners = new Set();
  let n = 0;
  return {
    listeners,
    events: async (onEvent) => {
      listeners.add(onEvent);
      return () => listeners.delete(onEvent);
    },
    capture: async (window) => {
      n++;
      const changed = n % 2 === 1;
      return { changed, jpeg: changed ? Buffer.from(`image-${window}-${n}`) : Buffer.alloc(0) };
    },
    emit(kind, json) {
      for (const l of listeners) l({ kind, atMs: Date.now(), json: JSON.stringify(json) });
    },
  };
}

let server;
let core;
let url;

test.before(async () => {
  core = fakeCore();
  server = http.createServer();
  attachLive(server, () => core);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `ws://127.0.0.1:${server.address().port}/api/stella/live`;
});

test.after(() => server.close());

const open = (ticket) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`${url}?ticket=${encodeURIComponent(ticket ?? '')}`);
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });

const next = (ws, predicate, ms = 3000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('rien reçu')), ms);
    const onMessage = (data, isBinary) => {
      const value = isBinary ? data : JSON.parse(data.toString());
      if (predicate(value, isBinary)) {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(value);
      }
    };
    ws.on('message', onMessage);
  });

test('sans ticket, ou ticket déjà utilisé : refusé', async () => {
  await assert.rejects(open(''), /401/);
  const ticket = issueTicket('u1');
  const ws = await open(ticket);
  ws.close();
  await assert.rejects(open(ticket), /401/, 'usage unique');
});

test('événements du core poussés à tous les tableaux de bord ouverts', async () => {
  const a = await open(issueTicket('u1'));
  const b = await open(issueTicket('u1'));
  await new Promise((r) => setTimeout(r, 50));
  const t0 = Date.now();
  const got = Promise.all([a, b].map((ws) => next(ws, (m) => m.type === 'event' && m.kind === 'action')));
  core.emit('action', { agent: 'nova', intent: 'Remplir la colonne B' });
  const [ea, eb] = await got;
  assert.equal(ea.data.agent, 'nova');
  assert.equal(eb.data.intent, 'Remplir la colonne B');
  assert.ok(Date.now() - t0 < 200, 'reçu sans attendre');
  a.close();
  b.close();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(core.listeners.size, 0, 'abonnement libéré quand plus personne ne regarde');
});

test('images d’une fenêtre : seulement quand elles changent, arrêt sur « unwatch »', async () => {
  const ws = await open(issueTicket('u1'));
  const frames = [];
  ws.on('message', (data, isBinary) => isBinary && frames.push(data));
  ws.send(JSON.stringify({ type: 'watch', window: 4242, width: 480, fps: 20 }));
  await new Promise((r) => setTimeout(r, 600));
  ws.send(JSON.stringify({ type: 'unwatch', window: 4242 }));
  await new Promise((r) => setTimeout(r, 150));
  const count = frames.length;
  assert.ok(count >= 3, `${count} images reçues`);
  const first = frames[0];
  assert.equal(first.readUInt32BE(0), 4242, 'identifiant de fenêtre en tête');
  assert.match(first.subarray(4).toString(), /^image-4242-\d+$/);
  // Une capture sur deux est inchangée : rien n'est envoyé pour elle.
  const ids = frames.map((f) => Number(f.subarray(4).toString().split('-')[2]));
  assert.ok(ids.every((id) => id % 2 === 1), 'aucune image inchangée envoyée');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(frames.length, count, 'plus rien après « unwatch »');
  ws.close();
});

test('chacun ne voit que ses agents : événements et images filtrés par utilisateur', async () => {
  const core2 = fakeCore();
  const server2 = http.createServer();
  const owner = (agent) => String(agent || '').split('@')[1];
  attachLive(server2, () => core2, {
    canSee: (viewer, event) => event.data?.agent == null || viewer.admin || owner(event.data.agent) === viewer.userId,
    canWatch: async (viewer, window) => viewer.admin || (viewer.userId === 'alice' && window === 1111),
  });
  await new Promise((r) => server2.listen(0, '127.0.0.1', r));
  const base = `ws://127.0.0.1:${server2.address().port}/api/stella/live`;
  const connect = (ticket) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`${base}?ticket=${ticket}`);
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
  const alice = await connect(issueTicket('alice'));
  const bob = await connect(issueTicket('bob'));
  const bobMessages = [];
  bob.on('message', (d, isBinary) => bobMessages.push(isBinary ? 'image' : JSON.parse(d.toString())));
  await new Promise((r) => setTimeout(r, 50));

  const aliceGot = next(alice, (m) => m.type === 'event' && m.kind === 'action');
  core2.emit('action', { agent: 'stella@alice', intent: 'Tâche privée d’Alice' });
  core2.emit('emergency_stop', { source: 'keyboard' });
  assert.equal((await aliceGot).data.intent, 'Tâche privée d’Alice');

  bob.send(JSON.stringify({ type: 'watch', window: 1111, width: 480, fps: 20 }));
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(!bobMessages.some((m) => m.kind === 'action'), 'Bob ne voit pas les actions d’Alice');
  assert.ok(bobMessages.some((m) => m.kind === 'emergency_stop'), 'les événements du poste restent visibles');
  assert.ok(!bobMessages.includes('image'), 'Bob ne reçoit aucune image de la fenêtre d’Alice');
  assert.ok(bobMessages.some((m) => m.type === 'frame_error'));
  alice.close();
  bob.close();
  server2.close();
});
