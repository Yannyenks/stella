// Critères d'acceptation de la phase 4 (contrôle utilisateur), en réel sur une fenêtre et des
// fichiers créés par le test : rembobinage (champ + fichier), règles durables, cartes d'accord,
// journal chiffré, coffre dont la valeur ne fuit jamais. Ignoré hors Windows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createCoreSupervisor } = require('../core');

const skip = process.platform !== 'win32';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-p4-'));
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-p4-fichiers-'));
const address = String.raw`\\.\pipe\stella-core-p4-` + process.pid;
const title = `STELLA test phase4 ${process.pid}`;
const vaultName = `test-phase4-${process.pid}`;
const secret = `S3cret-${process.pid}-${Math.random().toString(36).slice(2)}`;
const sup = createCoreSupervisor({
  binary: process.env.STELLA_CORE_BIN || 'C:/stella-build/target/release/stella-core.exe',
  clientDir: path.join(__dirname, '..', '..', 'stella-core', 'clients', 'node'),
  dataDir,
  logFile: path.join(dataDir, 'core.log'),
  address,
});
const c = sup.client;
const mcpDir = path.join(__dirname, '..', '..', 'stella-core', 'clients', 'mcp');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let form = null;
let win = null;

const act = (op, args = {}, extra = {}) => ({
  agent: 'nova',
  screen: 'real',
  level: 'accessibility',
  target: { app: 'powershell.exe', window: win.window, role: 'edit', name: 'Champ STELLA' },
  op,
  args,
  intent: `Test phase 4 : ${op}`,
  reversible: true,
  inverse: { op: 'noop', target: {}, args: {} },
  ...extra,
});

async function fieldValue() {
  const p = await c.perceive(win.window, { full: '1' });
  return p.elements.find((e) => e.name === 'Champ STELLA')?.value;
}

async function mcp(agent) {
  const esm = (f) => `file:///${path.join(mcpDir, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client', f).split(path.sep).join('/')}`;
  const { Client } = await import(esm('index.js'));
  const { StdioClientTransport } = await import(esm('stdio.js'));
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

/** Répond à la première carte d'accord qui apparaît (comme l'utilisateur dans STELLA). */
async function answerNextCard(approve) {
  for (let i = 0; i < 50; i++) {
    const [card] = await c.permissions();
    if (card) return { card, reply: await c.answer(card.id, approve) };
    await sleep(200);
  }
  throw new Error('aucune carte d’accord');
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
  await c.vaultDelete(vaultName).catch(() => undefined);
  await sup.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(workDir, { recursive: true, force: true });
});

test('rembobinage : le champ et le fichier reviennent à leur état', { skip }, async () => {
  const file = path.join(workDir, 'rapport.txt');
  const created = path.join(workDir, 'nouveau.txt');
  fs.writeFileSync(file, 'version originale');
  const since = Date.now() - 1;
  assert.equal((await c.submit(act('set_value', { value: 'modifié par Nova' }))).status, 'executed');
  await c.snapshotFile(file, { agent: 'nova' });
  fs.writeFileSync(file, 'version abîmée par un agent');
  const snap = await c.snapshotFile(created, { agent: 'nova' });
  assert.equal(snap.existed, false);
  fs.writeFileSync(created, 'fichier créé par un agent');
  assert.equal(await fieldValue(), 'modifié par Nova');

  const reply = await c.rewind({ agent: 'nova', sinceMs: since });
  assert.ok(reply.rewound >= 3, `3 actions défaites (${reply.rewound})`);
  assert.equal(await fieldValue(), 'avant');
  assert.equal(fs.readFileSync(file, 'utf8'), 'version originale');
  assert.equal(fs.existsSync(created), false, 'fichier créé par l’agent supprimé');
  // Sauvegarde chiffrée : le contenu n'apparaît pas en clair sur le disque.
  const saved = fs.readdirSync(path.join(dataDir, 'sauvegardes')).map((f) => fs.readFileSync(path.join(dataDir, 'sauvegardes', f)));
  assert.ok(saved.length >= 1);
  assert.ok(saved.every((b) => !b.includes('version originale')));
});

test('carte d’accord : « Autoriser » exécute, « Refuser » bloque', { skip }, async () => {
  const pending = c.submit(act('set_value', { value: 'envoyé' }, { external_effect: true }));
  const ask = await pending;
  assert.equal(ask.decision, 'ask');
  assert.ok(ask.permissionId, 'demande d’accord ouverte');
  const cards = await c.permissions();
  assert.ok(cards.some((p) => p.id === ask.permissionId && p.action.intent.includes('set_value')));
  const approved = await c.answer(ask.permissionId, true);
  assert.equal(approved.status, 'executed');
  assert.equal(await fieldValue(), 'envoyé');
  assert.equal(await c.permissionStatus(ask.permissionId), 'approved');
  await assert.rejects(c.answer(ask.permissionId, true), /déjà répondue|inconnue/, 'une seule réponse par carte');

  const second = await c.submit(act('set_value', { value: 'refusé' }, { external_effect: true }));
  const refused = await c.answer(second.permissionId, false);
  assert.equal(refused.status, 'refused');
  assert.equal(await fieldValue(), 'envoyé');

  // L'agent, côté MCP, attend la réponse de l'utilisateur.
  const nova = await mcp('nova');
  try {
    const waiting = nova.call('bureau_agir', { application: 'powershell.exe', fenetre: win.window, operation: 'set_value', role: 'edit', nom: 'Champ STELLA', valeur: 'par la carte', intention: 'Test carte MCP', effet_externe: true });
    await answerNextCard(true);
    const r = await waiting;
    assert.equal(r.accord, 'utilisateur');
    assert.equal(r.statut, 'executed');
    assert.equal(await fieldValue(), 'par la carte');
  } finally {
    await nova.close();
  }
});

test('règle durable : « Refuser » survit au redémarrage et l’emporte sur un accord', { skip }, async () => {
  await c.setPolicy({ id: 'p4-deny', scope: { kind: 'app', value: 'powershell.exe' }, level: 'deny' });
  await sup.stop();
  await sup.start();
  const policies = (await c.listPolicies()).policyJson.map((p) => JSON.parse(p));
  assert.ok(policies.some((p) => p.id === 'p4-deny' && p.level === 'deny'), 'règle rechargée');
  const reply = await c.submit(act('set_value', { value: 'interdit' }, { approval_id: 'utilisateur:force' }));
  assert.equal(reply.decision, 'deny');
  assert.notEqual(await fieldValue(), 'interdit');
  await c.removePolicy('p4-deny');
  await sup.stop();
  await sup.start();
  assert.ok(!(await c.listPolicies()).policyJson.some((p) => p.includes('p4-deny')), 'suppression conservée');
});

test('journal chiffré : illisible sur le disque, clé protégée par Windows', { skip }, async () => {
  const db = fs.readFileSync(path.join(dataDir, 'journal-chiffre.db'));
  const wal = path.join(dataDir, 'journal-chiffre.db-wal');
  const raw = Buffer.concat([db, fs.existsSync(wal) ? fs.readFileSync(wal) : Buffer.alloc(0)]);
  assert.ok(!raw.includes('Test phase 4'), 'intentions chiffrées');
  assert.ok(!raw.includes('modifié par Nova'), 'valeurs chiffrées');
  const key = fs.readFileSync(path.join(dataDir, 'journal.cle'));
  assert.ok(key.length > 100, 'clé enveloppée par DPAPI (pas 32 octets en clair)');
  // Et il reste lisible par la session : le journal se relit après redémarrage.
  assert.ok((await c.journal({ agent: 'nova', limit: 5 })).length > 0);
});

test('coffre : la valeur est saisie sans jamais apparaître', { skip }, async () => {
  assert.ok((await c.vaultPut(vaultName, secret)).includes(vaultName));
  const nova = await mcp('nova');
  try {
    const names = await nova.call('coffre_lister', {});
    assert.ok(names.entrees.includes(vaultName));
    assert.ok(!JSON.stringify(names).includes(secret));
    const waiting = nova.call('coffre_saisir', { entree: vaultName, application: 'powershell.exe', fenetre: win.window, role: 'edit', nom: 'Champ STELLA', intention: 'Saisir le mot de passe de test' });
    const { card } = await answerNextCard(true);
    assert.ok(!JSON.stringify(card).includes(secret), 'la carte ne montre pas le secret');
    const r = await waiting;
    assert.equal(r.statut, 'executed');
    assert.ok(!JSON.stringify(r).includes(secret), 'l’agent ne reçoit pas le secret');
  } finally {
    await nova.close();
  }
  assert.equal(await fieldValue(), secret, 'le champ a bien reçu le secret');
  const journal = JSON.stringify(await c.journal({ limit: 200 }));
  assert.ok(!journal.includes(secret), 'absent du journal');
  await sleep(300);
  assert.ok(!fs.readFileSync(path.join(dataDir, 'core.log'), 'utf8').includes(secret), 'absent des journaux techniques');
  // Rien à rembobiner pour un secret : l'action n'a pas d'inverse.
  const entry = (await c.journal({ agent: 'nova', limit: 5 })).find((e) => e.action.op === 'fill_secret');
  assert.ok(entry && !entry.inverse);
  // Nettoyage : on efface le champ.
  await c.submit(act('set_value', { value: 'avant' }));
});
