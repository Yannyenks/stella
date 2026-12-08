// Pilotes Windows réels de stella-core, sur une fenêtre de test créée et fermée par le test
// (jamais sur les fenêtres de l'utilisateur). Ignoré hors Windows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createCoreSupervisor } = require('../core');

const skip = process.platform !== 'win32';
const binary = process.env.STELLA_CORE_BIN || 'C:/stella-build/target/release/stella-core.exe';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-win-'));
const title = `STELLA test pilotes ${process.pid}`;
const sup = createCoreSupervisor({
  binary,
  clientDir: path.join(__dirname, '..', '..', 'stella-core', 'clients', 'node'),
  dataDir,
  logFile: path.join(dataDir, 'core.log'),
  address: String.raw`\\.\pipe\stella-core-win-` + process.pid,
});
const c = sup.client;
let form = null;
let win = null;

const act = (op, target, args = {}) => ({
  agent: 'nova',
  screen: 'real',
  level: 'accessibility',
  target: { app: 'powershell.exe', window: win.window, ...target },
  op,
  args,
  intent: `Test : ${op}`,
  reversible: true,
  inverse: { op: 'noop', target: {}, args: {} },
});

async function findWindow(predicate, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const found = (await c.windows()).find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

test.before(async () => {
  if (skip) return;
  await sup.start();
  form = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'fixtures', 'fenetre-test.ps1'), '-Titre', title], { stdio: 'ignore', windowsHide: false });
  win = await findWindow((w) => w.title === title);
  assert.ok(win, 'fenêtre de test ouverte');
});

test.after(async () => {
  if (form && form.exitCode === null) form.kill();
  await sup.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('perception : arbre d’accessibilité de la fenêtre', { skip }, async () => {
  const tree = await c.tree(win.window, 6);
  const names = JSON.stringify(tree);
  assert.match(names, /Champ STELLA/);
  assert.match(names, /Valider/);
});

test('action sémantique : valeur écrite et inverse lu dans l’état réel', { skip }, async () => {
  const reply = await c.submit(act('set_value', { role: 'edit', name: 'Champ STELLA' }, { value: 'Bonjour de Nova' }));
  assert.equal(reply.method, 'semantic');
  assert.equal(reply.status, 'executed');
  assert.equal(reply.observed, 'Bonjour de Nova');
  const [entry] = await c.journal({ limit: 1 });
  assert.equal(entry.inverse.args.value, 'avant', 'inverse = contenu réel avant l’action');
});

test('rembobinage : le champ retrouve son contenu d’origine', { skip }, async () => {
  const reply = await c.rewind({ agent: 'nova' });
  assert.equal(reply.failures.length, 0, reply.failures.join(' ; '));
  const tree = JSON.stringify(await c.tree(win.window, 6));
  assert.match(tree, /"value":"avant"/);
});

test('bouton activé sans souris (invoke) : le titre change', { skip }, async () => {
  await c.submit(act('set_value', { role: 'edit', name: 'Champ STELLA' }, { value: 'B2' }));
  const reply = await c.submit(act('invoke', { role: 'button', name: 'Valider' }));
  assert.equal(reply.status, 'executed');
  assert.ok(await findWindow((w) => w.title.includes('valide : B2'), 5000), 'titre mis à jour par le clic sémantique');
});

test('arrêt d’urgence : plus aucune action, même sur la vraie fenêtre', { skip }, async () => {
  await c.emergencyStop('keyboard');
  const reply = await c.submit(act('set_value', { role: 'edit', name: 'Champ STELLA' }, { value: 'interdit' }));
  assert.equal(reply.decision, 'deny');
  await c.resume();
});
