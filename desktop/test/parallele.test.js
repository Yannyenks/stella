// Stella travaille en parallèle de l'utilisateur et tout se voit dans Constellation :
// - un logiciel ouvert par l'agent s'affiche sur un écran invisible, rattaché à l'agent ;
// - l'activité d'un autre outil (fichiers, terminal) est déclarée et apparaît dans la frise ;
// - seule une fenêtre lancée par les outils de Stella est rattachée (filiation des processus).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCoreSupervisor } = require('../core');

const skip = process.platform !== 'win32';
const root = path.join(__dirname, '..', '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-par-'));
const address = String.raw`\\.\pipe\stella-core-par-` + process.pid;
const sup = createCoreSupervisor({
  binary: process.env.STELLA_CORE_BIN || 'C:/stella-build/target/release/stella-core.exe',
  clientDir: path.join(root, 'stella-core', 'clients', 'node'),
  dataDir,
  logFile: path.join(dataDir, 'core.log'),
  address,
});
const c = sup.client;
const mcpDir = path.join(root, 'stella-core', 'clients', 'mcp');
let opened = null;

async function mcp(owner) {
  const esm = (f) => `file:///${path.join(mcpDir, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client', f).split(path.sep).join('/')}`;
  const { Client } = await import(esm('index.js'));
  const { StdioClientTransport } = await import(esm('stdio.js'));
  const client = new Client({ name: 'test-parallele', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(mcpDir, 'server.mjs')], env: { ...process.env, STELLA_OWNER: owner, STELLA_CORE_ADDRESS: address } }));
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
  if (!skip) await sup.start();
});

test.after(async () => {
  if (opened?.pid) {
    try {
      process.kill(opened.pid);
    } catch {
      /* déjà fermé */
    }
  }
  if (!skip) await sup.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('logiciel ouvert par l’agent : sur un écran invisible, visible dans Constellation', { skip, timeout: 60_000 }, async () => {
  const owner = 'a1b2c3d4e5f6a7b8c9d0e1f2';
  const agent = await mcp(owner);
  try {
    const r = await agent.call('bureau_ouvrir_application', { application: 'mspaint.exe', intention: 'Préparer un schéma' });
    assert.ok(r.fenetre, JSON.stringify(r));
    assert.equal(r.ecran, 'écran invisible');
    opened = (await c.windows()).find((w) => w.window === r.fenetre);
    const agents = await c.agents();
    const mine = agents.find((a) => a.agent === `stella@${owner}`);
    assert.ok(mine, 'agent rattaché à son utilisateur');
    assert.ok(mine.windows.some((w) => w.window === r.fenetre && w.screen !== 'real'), 'fenêtre rattachée, hors de l’écran réel');
    assert.equal(mine.intent, 'Préparer un schéma');
    const frame = await c.capture(r.fenetre, 480);
    assert.ok(frame.jpeg.length > 0, 'image en direct malgré l’écran invisible');
  } finally {
    await agent.close();
  }
  const refused = await (await mcp(owner)).call('bureau_ouvrir_application', { application: 'powershell.exe', intention: 'Essai interdit' });
  assert.match(String(refused), /ne s’ouvre pas/);
});

test('activité d’un autre outil : déclarée, dans la frise, sans rien injecter', { skip }, async () => {
  await c.note({ agent: 'stella@u42', intent: 'Écrit un fichier — chapitre1.html', op: 'fichiers.write_file', status: 'executed' });
  await c.note({ agent: 'stella@u42', intent: 'Lance une commande', op: 'terminal.start_process', status: 'failed' });
  const journal = await c.journal({ agent: 'stella@u42', limit: 5 });
  assert.deepEqual(journal.map((e) => e.action.op).sort(), ['fichiers.write_file', 'terminal.start_process']);
  assert.ok(journal.every((e) => !e.inverse), 'rien à rembobiner : aucune injection');
  assert.equal(journal.find((e) => e.action.op === 'terminal.start_process').status, 'failed');
  assert.equal((await c.agents()).find((a) => a.agent === 'stella@u42').actions, 2);
});

test('filiation : seules les fenêtres lancées par les outils de Stella sont rattachées', () => {
  const { launchedByAgent } = require(path.join(root, 'platform', 'api', 'server', 'services', 'stellaActivity.js'));
  const table = new Map([
    [10, { parent: 9, command: 'C:\\Program Files\\Microsoft\\Edge\\msedge.exe --type=browser' }],
    [9, { parent: 8, command: 'node C:\\Stella\\.runtime\\mcp\\node_modules\\@playwright\\mcp\\cli.js' }],
    [8, { parent: 1, command: 'node api/server/index.js' }],
    [20, { parent: 19, command: 'C:\\Windows\\System32\\notepad.exe' }],
    [19, { parent: 1, command: 'C:\\Windows\\explorer.exe' }],
  ]);
  assert.equal(launchedByAgent(10, table), true, 'navigateur piloté par Stella');
  assert.equal(launchedByAgent(20, table), false, 'Bloc-notes ouvert par l’utilisateur : jamais déplacé');
  assert.equal(launchedByAgent(999, table), false);
});
