// Critères d'acceptation de la phase 3 (perception hybride et orchestration), en réel sur une
// fenêtre de test créée par le test. Le « petit cerveau » utilise Ollama s'il est lancé.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createCoreSupervisor } = require('../core');

const skip = process.platform !== 'win32';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-p3-'));
const address = String.raw`\\.\pipe\stella-core-p3-` + process.pid;
const title = `STELLA test phase3 ${process.pid}`;
const sup = createCoreSupervisor({
  binary: process.env.STELLA_CORE_BIN || 'C:/stella-build/target/release/stella-core.exe',
  clientDir: path.join(__dirname, '..', '..', 'stella-core', 'clients', 'node'),
  dataDir,
  logFile: path.join(dataDir, 'core.log'),
  address,
});
const c = sup.client;
const mcpDir = path.join(__dirname, '..', '..', 'stella-core', 'clients', 'mcp');
let form = null;
let win = null;

/** Client MCP vers le serveur Constellation, au nom d'un agent donné. */
async function mcp(agent) {
  const { Client } = await import(`file:///${path.join(mcpDir, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js').split(path.sep).join('/')}`);
  const { StdioClientTransport } = await import(`file:///${path.join(mcpDir, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js').split(path.sep).join('/')}`);
  const client = new Client({ name: `test-${agent}`, version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(mcpDir, 'server.mjs')], env: { ...process.env, STELLA_AGENT_NAME: agent, STELLA_CORE_ADDRESS: address } }));
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    const t = r.content[0].text;
    try {
      return JSON.parse(t);
    } catch {
      return t;
    }
  };
  return { call, close: () => client.close() };
}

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

test('perception sans image, puis « inchangé » si rien ne bouge', { skip }, async () => {
  const first = await c.perceive(win.window);
  assert.equal(first.level, 'accessibility', 'accessibilité suffisante : pas de vision');
  assert.ok(first.elements.some((e) => e.role === 'button' && e.name === 'Valider'));
  assert.equal(first.jpeg.length, 0);
  const second = await c.perceive(win.window);
  assert.equal(second.unchanged, true);
  assert.equal(second.elements.length, 0, 'rien n’est renvoyé au modèle');
});

test('petit cerveau : « le bouton Valider » trouvé sans grand modèle', { skip }, async () => {
  const nova = await mcp('nova');
  try {
    const r = await nova.call('bureau_trouver', { fenetre: win.window, application: 'powershell.exe', description: 'le bouton Valider' });
    assert.equal(r.trouve, true);
    assert.equal(r.role, 'button');
    assert.equal(r.nom, 'Valider');
    assert.match(r.source, /direct|modele_local/);
    const fuzzy = await nova.call('bureau_trouver', { fenetre: win.window, application: 'powershell.exe', description: 'le bouton pour confirmer la saisie' });
    assert.equal(fuzzy.nom, 'Valider', `trouvé par ${fuzzy.source}`);
  } finally {
    await nova.close();
  }
});

test('mémoire d’interface : un chemin appris par Orion est réutilisé par Lyra', { skip }, async () => {
  const orion = await mcp('orion');
  const lyra = await mcp('lyra');
  try {
    const act = await orion.call('bureau_agir', {
      application: 'powershell.exe', fenetre: win.window, role: 'edit', nom: 'Champ STELLA', operation: 'set_value',
      valeur: 'Appris par Orion', intention: 'Remplir le champ STELLA', attendu: 'Appris par Orion',
    });
    assert.equal(act.statut, 'executed');
    await new Promise((r) => setTimeout(r, 300));
    const r = await lyra.call('bureau_trouver', { fenetre: win.window, application: 'powershell.exe', description: 'remplir le champ STELLA' });
    assert.equal(r.source, 'memoire');
    assert.equal(r.nom, 'Champ STELLA');
    assert.equal(r.appris_par, 'orion');
  } finally {
    await orion.close();
    await lyra.close();
  }
});

test('vérification après action : un effet non constaté est un échec', { skip }, async () => {
  const target = { app: 'powershell.exe', window: win.window, role: 'edit', name: 'Champ STELLA' };
  const ok = await c.submit({ agent: 'nova', screen: 'real', level: 'accessibility', target, op: 'set_value', args: { value: 'B2 = 18 450 000', expect: '18 450 000' }, intent: 'Écrire B2', reversible: true, inverse: { op: 'noop', target: {}, args: {} } });
  assert.equal(ok.status, 'executed');
  const ko = await c.submit({ agent: 'nova', screen: 'real', level: 'accessibility', target, op: 'set_value', args: { value: 'autre chose', expect: '99 999' }, intent: 'Écrire B3', reversible: true, inverse: { op: 'noop', target: {}, args: {} } });
  assert.equal(ko.status, 'failed');
  assert.match(ko.reason, /effet attendu non constaté/);
});

test('ordonnanceur : au-delà des places, l’agent suivant attend son tour', { skip }, async () => {
  const before = await c.slots();
  const target = { app: 'powershell.exe', window: win.window, role: 'edit', name: 'Champ STELLA' };
  const extra = Array.from({ length: before.slots + 1 }, (_, i) => `agent-${i}`);
  const replies = [];
  for (const agent of extra) {
    replies.push(await c.submit({ agent, screen: 'virt-9', level: 'accessibility', target, op: 'read', args: {}, intent: 'Lire', reversible: true, inverse: { op: 'noop', target: {}, args: {} } }));
  }
  const queued = replies.filter((r) => /file d'attente/.test(r.reason));
  assert.ok(queued.length >= 1, `au moins un agent en attente (places : ${before.slots})`);
  const status = await c.slots();
  assert.ok(status.active.length <= status.slots);
  // Une place rendue fait passer le premier de la file.
  await c.releaseSlot(status.active[0]);
  const next = await c.slots();
  assert.ok(next.queue.length < status.queue.length || next.active.length === next.slots);
});
