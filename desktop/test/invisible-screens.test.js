// Phase 2, étape A : écrans invisibles logiciels, sur une fenêtre de test créée par le test.
// Vérifie qu'une fenêtre déplacée hors de l'écran reste dessinée, capturable et pilotable,
// puis revient exactement à sa place. Ignoré hors Windows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createCoreSupervisor } = require('../core');

const skip = process.platform !== 'win32';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-ecrans-'));
const title = `STELLA test ecrans ${process.pid}`;
const sup = createCoreSupervisor({
  binary: process.env.STELLA_CORE_BIN || 'C:/stella-build/target/release/stella-core.exe',
  clientDir: path.join(__dirname, '..', '..', 'stella-core', 'clients', 'node'),
  dataDir,
  logFile: path.join(dataDir, 'core.log'),
  address: String.raw`\\.\pipe\stella-core-ecrans-` + process.pid,
});
const c = sup.client;
let form = null;
let win = null;

test.before(async () => {
  if (skip) return;
  await sup.start();
  form = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'fixtures', 'fenetre-test.ps1'), '-Titre', title], { stdio: 'ignore' });
  for (let i = 0; i < 75 && !win; i++) {
    await new Promise((r) => setTimeout(r, 200));
    win = (await c.windows()).find((w) => w.title === title);
  }
  assert.ok(win, 'fenêtre de test ouverte');
});

test.after(async () => {
  if (form && form.exitCode === null) form.kill();
  await sup.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('capture d’une fenêtre visible', { skip }, async () => {
  const frame = await c.capture(win.window, 480);
  assert.ok(frame.changed);
  assert.ok(frame.jpeg.length > 1000, `JPEG de ${frame.jpeg.length} octets`);
  assert.equal(frame.screenId, 'real');
});

test('hors de l’écran : toujours dessinée, capturée et pilotable', { skip }, async () => {
  const screens = await c.createScreen(1920, 1080);
  const virt = screens.find((s) => s.kind === 'virtual');
  assert.ok(virt, 'écran invisible créé');
  await c.moveWindow(win.window, virt.id);

  const target = { app: 'powershell.exe', window: win.window, role: 'edit', name: 'Champ STELLA' };
  const reply = await c.submit({ agent: 'orion', screen: virt.id, level: 'accessibility', target, op: 'set_value', args: { value: 'Écrit hors de l’écran' }, intent: 'Je travaille sur mon écran invisible', reversible: true, inverse: { op: 'noop', target: {}, args: {} } });
  assert.equal(reply.status, 'executed');
  assert.equal(reply.method, 'semantic');

  const frame = await c.capture(win.window, 480);
  assert.equal(frame.screenId, virt.id);
  assert.ok(frame.changed, 'la capture reflète le changement fait hors de l’écran');
  assert.ok(frame.jpeg.length > 1000);
  fs.writeFileSync(path.join(os.tmpdir(), 'stella-capture-hors-ecran.jpg'), frame.jpeg);

  const agents = await c.agents();
  const orion = agents.find((a) => a.agent === 'orion');
  assert.equal(orion.windows[0].screen, virt.id);
  assert.equal(orion.intent, 'Je travaille sur mon écran invisible');
});

test('capture sur changement : rien n’est renvoyé si l’image est identique', { skip }, async () => {
  await c.capture(win.window, 480);
  const again = await c.capture(win.window, 480);
  assert.equal(again.changed, false);
  assert.equal(again.jpeg.length, 0);
});

test('téléportation : la fenêtre revient exactement sur l’écran réel', { skip }, async () => {
  const screens = await c.screens();
  const virt = screens.find((s) => s.kind === 'virtual');
  await c.destroyScreen(virt.id);
  const frame = await c.capture(win.window, 480);
  assert.equal(frame.screenId, 'real');
  assert.ok((await c.screens()).every((s) => s.kind === 'real'));
});
