// Critères d'acceptation de la phase 0, avec le vrai binaire stella-core.
//   STELLA_CORE_BIN : chemin du binaire (par défaut la version optimisée de C:/stella-build).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCoreSupervisor } = require('../core');

const binary =
  process.env.STELLA_CORE_BIN ||
  path.join('C:', 'stella-build', 'target', 'release', process.platform === 'win32' ? 'stella-core.exe' : 'stella-core');
const clientDir = path.join(__dirname, '..', '..', 'stella-core', 'clients', 'node');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-core-test-'));
const address = process.platform === 'win32' ? `\\\\.\\pipe\\stella-core-test-${process.pid}` : path.join(dataDir, 'core.sock');
const events = [];
// Pilotes factices : critères de la phase 0, déterministes (les pilotes réels ont leur propre test).
const supervisor = createCoreSupervisor({ binary, clientDir, dataDir, logFile: path.join(dataDir, 'core.log'), address, extraArgs: ['--fake-drivers'], onEvent: (e) => events.push(e) });
const { client } = supervisor;

const action = (op, screen = 'virt-1') => ({
  agent: 'nova',
  screen,
  level: 'accessibility',
  target: { app: 'NOTEPAD.EXE', window: 7, role: 'edit', name: 'Texte' },
  op,
  args: { value: 'Bonjour' },
  intent: 'Écrire dans le Bloc-notes',
  reversible: true,
  inverse: { op: 'set_value', target: { app: 'NOTEPAD.EXE', window: 7 }, args: { value: '' } },
});

test.after(async () => {
  await supervisor.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('démarre avec l’application en moins de 2 secondes', async () => {
  const { ms } = await supervisor.start();
  assert.ok(ms < 2000, `démarrage en ${ms} ms`);
});

test('action validée, exécutée et journalisée avec son inverse', async () => {
  const reply = await client.submit(action('set_value'));
  assert.equal(reply.decision, 'allow');
  assert.equal(reply.status, 'executed');
  const [entry] = await client.journal({ limit: 1 });
  assert.equal(entry.status, 'executed');
  assert.equal(entry.inverse.op, 'set_value');
});

test('refus si l’humain travaille dans la fenêtre ou si une politique interdit', async () => {
  await client.reportHuman({ idleMs: 50, focusedWindow: 7, focusedApp: 'notepad.exe' });
  assert.equal((await client.submit(action('click', 'real'))).decision, 'deny');
  await client.reportHuman({ idleMs: 60000 });
  await client.setPolicy({ id: 'bloc', scope: { kind: 'app', value: 'notepad.exe' }, level: 'deny' });
  assert.equal((await client.submit(action('set_value'))).decision, 'deny');
  await client.removePolicy('bloc');
});

test('arrêt d’urgence en moins de 200 ms, puis reprise', async () => {
  const received = [];
  const unsubscribe = await client.events((e) => received.push(e));
  const t0 = process.hrtime.bigint();
  const state = await client.emergencyStop('keyboard');
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.equal(state.emergencyStop, true);
  assert.ok(ms < 200, `arrêt en ${ms.toFixed(1)} ms (aller-retour)`);
  assert.equal((await client.submit(action('set_value'))).decision, 'deny');
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(received.some((e) => e.kind === 'emergency_stop'));
  unsubscribe();
  assert.equal((await client.resume()).emergencyStop, false);
});

test('redémarre seul en moins de 3 secondes après un plantage', async () => {
  const before = supervisor.pid();
  process.kill(before);
  const t0 = Date.now();
  let health = null;
  while (Date.now() - t0 < 3000) {
    try {
      if (supervisor.pid() && supervisor.pid() !== before) health = await client.health();
      if (health?.status === 'ok') break;
    } catch {
      /* pas encore relancé */
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  const ms = Date.now() - t0;
  assert.equal(health?.status, 'ok', 'service relancé');
  assert.ok(ms < 3000, `relancé en ${ms} ms`);
  assert.ok(events.some((e) => e.type === 'crash'));
  // Le journal sur disque a survécu au plantage.
  assert.ok((await client.journal({ limit: 10 })).length >= 1);
});
