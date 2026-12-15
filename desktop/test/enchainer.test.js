// Plans groupés : le serveur Constellation réel exécute en un appel une suite d'actions
// (remplir puis valider), chacune validée par l'arbitre ; les outils de réflexes sont exposés.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createCoreSupervisor } = require('../core');

const skip = process.platform !== 'win32';
const mcpDir = path.join(__dirname, '..', '..', 'stella-core', 'clients', 'mcp');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-enchainer-'));
const address = String.raw`\\.\pipe\stella-core-enchainer-` + process.pid;
const title = `STELLA test enchainer ${process.pid}`;
const sup = createCoreSupervisor({
  binary: process.env.STELLA_CORE_BIN || 'C:/stella-build/target/release/stella-core.exe',
  clientDir: path.join(mcpDir, '..', 'node'),
  dataDir,
  logFile: path.join(dataDir, 'core.log'),
  address,
});
const sdk = (p) => import(new URL(`file:///${path.join(mcpDir, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', p).replace(/\\/g, '/')}`).href);
let form;
let client;

test.after(async () => {
  await client?.close().catch(() => undefined);
  if (form && form.exitCode === null) form.kill();
  if (!skip) await sup.stop().catch(() => undefined);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('un seul appel : le champ est rempli puis validé, à travers l’arbitre', { skip, timeout: 120_000 }, async () => {
  await sup.start();
  form = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'fixtures', 'fenetre-test.ps1'), '-Titre', title], { stdio: 'ignore' });
  let win;
  for (let i = 0; i < 75 && !win; i++) {
    await new Promise((r) => setTimeout(r, 200));
    win = (await sup.client.windows()).find((w) => w.title === title);
  }
  assert.ok(win, 'fenêtre de test ouverte');

  const { Client } = await sdk('client/index.js');
  const { StdioClientTransport } = await sdk('client/stdio.js');
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(mcpDir, 'server.mjs')], env: { ...process.env, STELLA_CORE_ADDRESS: address } }));
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const name of ['bureau_enchainer', 'reflexe_executer', 'reflexe_memoriser']) assert.ok(names.includes(name), name);

  const etapes = [
    { operation: 'set_value', role: 'edit', nom: 'Champ STELLA', valeur: 'Bonjour équipe', intention: 'Je saisis le message', attendu: 'Bonjour équipe' },
    { operation: 'invoke', role: 'button', nom: 'Valider', intention: 'Je valide' },
  ];
  let out;
  for (let attempt = 0; attempt < 8; attempt++) {
    const t0 = Date.now();
    const r = await client.callTool({ name: 'bureau_enchainer', arguments: { application: 'powershell.exe', fenetre: win.window, etapes } });
    out = { ...JSON.parse(r.content[0].text), ms: Date.now() - t0 };
    if (out.termine || !/utilisateur/i.test(out.arret?.motif ?? '')) break;
    await new Promise((res) => setTimeout(res, 2000)); // l'utilisateur a la priorité : moment calme
  }
  console.log(`  ${out.etapes_faites}/${out.etapes} actions en un appel : ${out.ms} ms`);
  assert.equal(out.termine, true, JSON.stringify(out.arret));
  await new Promise((r) => setTimeout(r, 300));
  assert.match((await sup.client.windows()).find((w) => w.window === win.window).title, /valide : Bonjour équipe/);
});
