// Mode direct : accordé par l'utilisateur, Stella pilote le vrai curseur et le clavier sur
// l'écran réel, bien plus vite qu'une main. Testé sur une fenêtre créée par le test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createCoreSupervisor } = require('../core');

const skip = process.platform !== 'win32';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-direct-'));
const title = `STELLA test direct ${process.pid}`;
const sup = createCoreSupervisor({
  binary: process.env.STELLA_CORE_BIN || 'C:/stella-build/target/release/stella-core.exe',
  clientDir: path.join(__dirname, '..', '..', 'stella-core', 'clients', 'node'),
  dataDir,
  logFile: path.join(dataDir, 'core.log'),
  address: String.raw`\\.\pipe\stella-core-direct-` + process.pid,
});
const c = sup.client;
let form = null;
let win = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const act = (op, args = {}) => ({
  agent: 'stella@test',
  screen: 'real',
  level: 'accessibility',
  target: { app: 'powershell.exe', window: win.window, role: 'edit', name: 'Champ STELLA' },
  op,
  args,
  intent: `Test direct : ${op}`,
  reversible: true,
  inverse: { op: 'noop', target: {}, args: {} },
});

async function fieldValue() {
  const p = await c.perceive(win.window, { full: '1' });
  return p.elements.find((e) => e.name === 'Champ STELLA')?.value;
}

test.before(async () => {
  if (skip) return;
  await sup.start();
  form = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'fixtures', 'fenetre-test.ps1'), '-Titre', title], { stdio: 'ignore' });
  for (let i = 0; i < 75 && !win; i++) {
    await sleep(200);
    win = (await c.windows()).find((w) => w.title === title);
  }
  assert.ok(win, 'fenêtre de test ouverte');
});

test.after(async () => {
  if (form && form.exitCode === null) form.kill();
  if (!skip) await sup.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('sans le mode direct : action sur l’élément, sans curseur', { skip }, async () => {
  const r = await c.submit(act('set_value', { value: 'parallèle' }));
  assert.equal(r.status, 'executed');
  assert.equal(r.method, 'semantic');
  assert.equal((await c.getState()).direct, false);
});

test('mode direct : vrai curseur, champ rempli bien plus vite qu’une main', { skip }, async () => {
  const state = await c.setDirect(true, 5);
  assert.equal(state.direct, true);
  assert.ok(Number(state.directUntilMs) > Date.now(), 'échéance fixée');
  const text = 'Bonjour, je remplis ce champ en mode direct à vitesse machine.';
  // Le moindre geste de l'utilisateur interrompt Stella (voulu) : on réessaie dans un moment calme.
  let r;
  let ms = 0;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (!(await c.getState()).direct) await c.setDirect(true, 5);
    const t0 = Date.now();
    r = await c.submit(act('set_value', { value: text }));
    ms = Date.now() - t0;
    if (!/repris la main/.test(r.reason || '')) break;
    console.log('  (vous utilisez le PC : Stella vous rend la main, nouvel essai dans 2 s)');
    await sleep(2000);
  }
  assert.equal(r.status, 'executed', `${r.status} : ${r.reason || r.observed || '(sans motif)'}`);
  assert.equal(r.method, 'direct');
  await sleep(150);
  assert.equal(await fieldValue(), text);
  // Une personne rapide tape environ 6 caractères par seconde : ~10 s pour ce texte.
  console.log(`  ${text.length} caractères saisis au vrai clavier, curseur déplacé et clic compris : ${ms} ms`);
  assert.ok(ms < 1500, `${ms} ms`);
  // Texte court : tapé touche par touche au vrai clavier (accents compris).
  const short = await c.submit(act('set_value', { value: 'Été 2026' }));
  assert.equal(short.method, 'direct');
  assert.equal(short.status, 'executed', short.reason || '');
  await sleep(150);
  assert.equal(await fieldValue(), 'Été 2026');
  assert.equal((await c.submit(act('set_value', { value: text }))).status, 'executed');
  await sleep(150);
  const clicked = await c.submit({ ...act('invoke'), target: { ...act('invoke').target, role: 'button', name: 'Valider' } });
  assert.equal(clicked.method, 'direct');
  await sleep(300);
  assert.match((await c.windows()).find((w) => w.window === win.window).title, /valide : Bonjour/);
});

test('reprendre la main : le mode direct se retire, l’arrêt d’urgence aussi le coupe', { skip }, async () => {
  assert.equal((await c.setDirect(false)).direct, false);
  assert.equal((await c.submit(act('set_value', { value: 'retour' }))).method, 'semantic');
  await c.setDirect(true, 5);
  await c.emergencyStop('test');
  assert.equal((await c.getState()).direct, false, 'l’arrêt d’urgence retire le mode direct');
  await c.resume();
});
