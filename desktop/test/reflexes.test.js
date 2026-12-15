// Réflexes : une tâche réussie est mémorisée avec ses paramètres, puis rejouée sans le modèle,
// chaque étape repassant par l'arbitre. Logique pure, puis vrai stella-core sur une fenêtre de test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createCoreSupervisor } = require('../core');

const load = () => import(path.join(__dirname, '..', '..', 'stella-core', 'clients', 'mcp', 'reflexes.mjs').replace(/\\/g, '/').replace(/^([A-Za-z]):/, 'file:///$1:'));

test('mémorisation : seuls les champs utiles, valeurs variables en paramètres', async () => {
  const { templateSteps, paramsOf, instantiate, ReflexError } = await load();
  const actions = [
    { application: 'sage.exe', operation: 'read', role: 'edit', nom: 'Total' },
    { application: 'sage.exe', operation: 'set_value', role: 'edit', nom: 'Client', valeur: 'Dupont SARL', intention: 'Je saisis Dupont SARL', fenetre: 42, at: 1 },
    { application: 'sage.exe', operation: 'set_value', role: 'edit', nom: 'Montant', valeur: '150000', intention: 'Je saisis le montant' },
    { application: 'sage.exe', operation: 'click', x: 10, y: 20 },
    { application: 'sage.exe', operation: 'invoke', role: 'button', nom: 'Valider', irreversible: false },
  ];
  const steps = templateSteps(actions, { client: 'Dupont SARL', montant: '150000' });
  assert.equal(steps.length, 3, 'lecture et clic par coordonnées écartés');
  assert.equal(steps[0].valeur, '{{client}}');
  assert.equal(steps[0].intention, 'Je saisis {{client}}');
  assert.equal(steps[0].fenetre, undefined, 'la fenêtre n’est jamais mémorisée');
  assert.deepEqual(paramsOf(steps).sort(), ['client', 'montant']);
  const concrete = instantiate(steps, { client: 'Ngono & Fils', montant: '98000' });
  assert.equal(concrete[0].valeur, 'Ngono & Fils');
  assert.equal(concrete[1].valeur, '98000');
  assert.throws(() => instantiate(steps, { client: 'X' }), /manquants : montant/);
  assert.throws(() => templateSteps([], {}), ReflexError);
  assert.throws(() => templateSteps(actions, { 'Mauvais Nom': 'x' }), /invalide/);
});

test('rejeu : s’arrête à la première étape non exécutée et dit où reprendre', async () => {
  const { runReflex } = await load();
  const steps = [{ operation: 'set_value', intention: 'A' }, { operation: 'invoke', intention: 'B' }, { operation: 'invoke', intention: 'C' }];
  const done = [];
  const out = await runReflex(steps, {
    submitStep: async (step, i) => (done.push(i), i === 1 ? { decision: 'deny', statut: 'refused', motif: 'élément introuvable' } : { decision: 'allow', statut: 'executed' }),
  });
  assert.equal(out.termine, false);
  assert.equal(out.etapes_faites, 1);
  assert.deepEqual(out.arret, { etape: 2, action: 'B', decision: 'deny', statut: 'refused', motif: 'élément introuvable' });
  assert.deepEqual(done, [0, 1], 'rien n’est tenté après l’arrêt');
  const all = await runReflex(steps, { submitStep: async () => ({ decision: 'allow', statut: 'executed' }) });
  assert.equal(all.termine, true);
});

// ── Vrai stella-core ──
const skip = process.platform !== 'win32';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-reflexes-'));
const title = `STELLA test reflexe ${process.pid}`;
const sup = createCoreSupervisor({
  binary: process.env.STELLA_CORE_BIN || 'C:/stella-build/target/release/stella-core.exe',
  clientDir: path.join(__dirname, '..', '..', 'stella-core', 'clients', 'node'),
  dataDir,
  logFile: path.join(dataDir, 'core.log'),
  address: String.raw`\\.\pipe\stella-core-reflexes-` + process.pid,
});
let form;
let win;

test('vrai stella-core : mémorisé avec « Dupont », retrouvé par une autre formulation, rejoué avec « Ngono »', { skip, timeout: 120_000 }, async () => {
  const { templateSteps, instantiate, runReflex, reflexApp } = await load();
  const c = sup.client;
  await sup.start();
  form = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'fixtures', 'fenetre-test.ps1'), '-Titre', title], { stdio: 'ignore' });
  for (let i = 0; i < 75 && !win; i++) {
    await new Promise((r) => setTimeout(r, 200));
    win = (await c.windows()).find((w) => w.title === title);
  }
  assert.ok(win, 'fenêtre de test ouverte');

  // Même chemin que bureau_agir (serveur Constellation).
  const submitStep = (step) =>
    c
      .submit({
        agent: 'stella@test',
        screen: 'real',
        level: 'accessibility',
        target: { app: 'powershell.exe', window: win.window, role: step.role, name: step.nom },
        op: step.operation,
        args: step.valeur != null ? { value: step.valeur } : {},
        intent: step.intention ?? step.operation,
        reversible: true,
        inverse: { op: 'noop', target: {}, args: {} },
      })
      .then((r) => ({ decision: r.decision, statut: r.status, motif: r.reason }));

  // 1) La tâche est faite une première fois (par le modèle, ici simulé) : actions réussies.
  const actions = [
    { application: 'powershell.exe', operation: 'set_value', role: 'edit', nom: 'Champ STELLA', valeur: 'Bonjour Dupont', intention: 'Je saisis le message pour Dupont' },
    { application: 'powershell.exe', operation: 'invoke', role: 'button', nom: 'Valider', intention: 'Je valide' },
  ];
  for (const a of actions) {
    let r;
    for (let attempt = 0; attempt < 8; attempt++) {
      r = await submitStep(a);
      if (r.statut === 'executed' || !/utilisateur/i.test(r.motif ?? '')) break;
      await new Promise((res) => setTimeout(res, 2000));
    }
    assert.equal(r.statut, 'executed', r.motif);
  }

  // 2) Mémorisation avec paramètre, dans la mémoire partagée de stella-core.
  const steps = templateSteps(actions, { client: 'Dupont' });
  await c.remember({ app: reflexApp('powershell.exe'), intent: 'saisir et valider le message de bienvenue du client', agent: 'stella@test', steps });

  // 3) Plus tard, autre formulation, autre client : rejeu sans modèle.
  const reflex = await c.recall(reflexApp('powershell.exe'), 'valider le message de bienvenue du client');
  assert.ok(reflex, 'réflexe retrouvé malgré une formulation différente');
  // L'utilisateur qui travaille dans la fenêtre a la priorité (voulu) : on attend un moment calme.
  let out;
  let ms = 0;
  for (let attempt = 0; attempt < 8; attempt++) {
    const t0 = Date.now();
    out = await runReflex(instantiate(reflex.steps, { client: 'Ngono' }), { submitStep });
    ms = Date.now() - t0;
    if (out.termine || !/utilisateur/i.test(out.arret?.motif ?? '')) break;
    console.log('  (vous utilisez le PC : le réflexe attend, nouvel essai dans 2 s)');
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log(`  réflexe rejoué : ${out.etapes_faites}/${out.etapes} étapes en ${ms} ms (sans appel de modèle)`);
  assert.equal(out.termine, true, JSON.stringify(out.arret));
  await new Promise((r) => setTimeout(r, 300));
  assert.match((await c.windows()).find((w) => w.window === win.window).title, /valide : Bonjour Ngono/);
  assert.ok(ms < 3000, `${ms} ms`);
});

test.after(async () => {
  if (form && form.exitCode === null) form.kill();
  if (!skip) await sup.stop().catch(() => undefined);
  fs.rmSync(dataDir, { recursive: true, force: true });
});
