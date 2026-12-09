// Critères d'acceptation de la phase 5 (bureaux parallèles), sur des dossiers créés par le test :
// bifurcation rapide sans secrets, original intact et protégé, effets externes simulés puis proposés
// après la fusion, fusion atomique rembobinable, nettoyage, limite du nombre de branches.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCoreSupervisor } = require('../core');

const skip = process.platform !== 'win32';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-p5-'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-p5-travail-'));
const branchesDir = path.join(work, '.stella-branches');
const sup = createCoreSupervisor({
  binary: process.env.STELLA_CORE_BIN || 'C:/stella-build/target/release/stella-core.exe',
  clientDir: path.join(__dirname, '..', '..', 'stella-core', 'clients', 'node'),
  dataDir,
  logFile: path.join(dataDir, 'core.log'),
  address: String.raw`\\.\pipe\stella-core-p5-` + process.pid,
  extraArgs: ['--branches', branchesDir],
});
const c = sup.client;
const mcpDir = path.join(__dirname, '..', '..', 'stella-core', 'clients', 'mcp');

/** Espace de travail de test : 60 fichiers, un sous-dossier et des secrets. */
function makeProject(name) {
  const dir = path.join(work, name);
  fs.mkdirSync(path.join(dir, 'donnees'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'rapport.txt'), 'Rapport original');
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(dir, 'donnees', `ligne-${i}.csv`), `id;valeur\n${i};${'x'.repeat(4000)}\n`);
  fs.writeFileSync(path.join(dir, '.env'), 'CLE_API=ne-doit-jamais-sortir');
  fs.writeFileSync(path.join(dir, 'Mots de passe.txt'), 'secret');
  return dir;
}

const mail = (branch, attachment) => ({
  agent: `stella-${branch.split('/')[1]}`,
  screen: 'real',
  level: 'api',
  target: { app: 'outlook.exe' },
  op: 'send_mail',
  args: { to: 'client@example.com', attachment },
  intent: `Envoyer le rapport (${branch})`,
  reversible: false,
  inverse: null,
  external_effect: true,
  branch,
});

let project;
let set;
let mergedAt;

test.before(async () => {
  if (skip) return;
  await sup.start();
  project = makeProject('Projet');
});

test.after(async () => {
  await sup.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

test('bifurcation : 3 branches en moins d’une seconde, sans aucun secret', { skip }, async () => {
  const t0 = Date.now();
  set = await c.forkBranches({ folder: project, instructions: ['Version courte', 'Version détaillée', 'Version avec tableau'], criteria: 'clarté' });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1000, `bifurcation en ${elapsed} ms`);
  assert.equal(set.branches.length, 3);
  assert.equal(set.files, 61);
  assert.equal(set.skipped_secrets, 2);
  for (const b of set.branches) {
    assert.ok(b.path.startsWith(branchesDir), 'branches dans le dossier prévu');
    assert.equal(path.basename(b.path), 'Projet', 'même nom de dossier que l’original');
    assert.equal(fs.readdirSync(path.join(b.path, 'donnees')).length, 60);
    assert.ok(!fs.existsSync(path.join(b.path, '.env')), '.env jamais copié');
    assert.ok(!fs.existsSync(path.join(b.path, 'Mots de passe.txt')), 'mots de passe jamais copiés');
  }
  await assert.rejects(c.forkBranches({ folder: project, instructions: ['a', 'b'] }), /déjà en exploration/);
  await assert.rejects(c.forkBranches({ folder: project, instructions: ['une seule'] }), /2 à 4/);
});

test('exploration : chaque branche a sa copie, l’original reste intact et protégé', { skip }, async () => {
  const [b1, b2, b3] = set.branches;
  fs.writeFileSync(path.join(b1.path, 'rapport.txt'), 'Version courte');
  fs.writeFileSync(path.join(b2.path, 'rapport.txt'), 'Version détaillée, avec toutes les sections');
  fs.writeFileSync(path.join(b2.path, 'annexe.txt'), 'Annexe');
  fs.rmSync(path.join(b3.path, 'donnees', 'ligne-0.csv'));
  assert.equal(fs.readFileSync(path.join(project, 'rapport.txt'), 'utf8'), 'Rapport original');
  assert.ok(fs.existsSync(path.join(project, 'donnees', 'ligne-0.csv')));

  // Depuis une branche, toucher l'original est refusé par l'arbitre.
  const reply = await c.submit({ ...mail(`${set.id}/b1`, ''), external_effect: false, op: 'set_value', target: { app: 'notepad.exe', path: path.join(project, 'rapport.txt') } });
  assert.equal(reply.decision, 'deny');
  assert.match(reply.reason, /dossier original/);

  // Le juge voit ce que chaque branche a changé.
  const { compare } = await import(`file:///${path.join(mcpDir, 'judge.mjs').split(path.sep).join('/')}`);
  const diff = compare(project, b2.path);
  assert.deepEqual(diff.modifies, ['rapport.txt']);
  assert.deepEqual(diff.ajoutes, ['annexe.txt']);
  assert.deepEqual(diff.supprimes, [], 'les secrets écartés ne sont pas des suppressions');
  assert.deepEqual(compare(project, b3.path).supprimes, [path.join('donnees', 'ligne-0.csv')]);
});

test('effets externes simulés dans une branche, jamais exécutés', { skip }, async () => {
  const b2 = set.branches[1];
  const first = await c.submit(mail(`${set.id}/b2`, path.join(b2.path, 'rapport.txt')));
  assert.equal(first.decision, 'simulated');
  assert.equal(first.status, 'simulated');
  assert.ok(!first.permissionId, 'aucune demande d’accord pendant l’exploration');
  await c.submit(mail(`${set.id}/b2`, path.join(b2.path, 'annexe.txt')));
  const entry = (await c.journal({ agent: 'stella-b2', limit: 5 })).find((e) => e.id === first.actionId);
  assert.equal(entry.status, 'simulated');
  assert.equal((await c.permissions()).length, 0);
  const listed = (await c.branchSets()).find((s) => s.id === set.id);
  assert.equal(listed.branches[1].simulated.length, 2);
});

test('fusion atomique : la gagnante remplace l’original, les autres disparaissent, les envois deviennent des cartes', { skip }, async () => {
  await c.scoreBranch(set.id, 'b2', 8.5, 'La plus complète', 'test');
  await c.finishBranch(set.id, 'b2', 'Rapport détaillé et annexe');
  mergedAt = Date.now() - 1;
  const merged = await c.mergeBranch(set.id, 'b2');
  assert.equal(merged.set.status, 'merged');
  assert.equal(merged.permissions.length, 2);
  assert.equal(fs.readFileSync(path.join(project, 'rapport.txt'), 'utf8'), 'Version détaillée, avec toutes les sections');
  assert.ok(fs.existsSync(path.join(project, 'annexe.txt')));
  assert.ok(fs.existsSync(merged.set.kept), 'ancien état conservé pour la frise');
  for (const id of ['b1', 'b3']) assert.ok(!fs.existsSync(path.dirname(merged.set.branches.find((b) => b.id === id).path)), `${id} supprimée`);

  // Les cartes visent l'original, plus la branche.
  const cards = await c.permissions();
  assert.equal(cards.length, 2);
  for (const card of cards) {
    assert.ok(card.action.args.attachment.startsWith(project), card.action.args.attachment);
    assert.equal(card.action.branch, null);
  }
  const refused = await c.answer(cards[0].id, false);
  assert.equal(refused.status, 'refused');
  const replayed = await c.answer(cards[1].id, true);
  assert.notEqual(replayed.decision, 'ask', 'rejoué avec l’accord de l’utilisateur');
  assert.notEqual(replayed.status, 'simulated');
  assert.equal(await c.permissionStatus(cards[1].id), 'approved');
  await assert.rejects(c.mergeBranch(set.id, 'b1'), /déjà fusionnées/);
});

test('rembobinage de la fusion : l’ancien état revient, secrets compris', { skip }, async () => {
  const reply = await c.rewind({ agent: 'stella', sinceMs: mergedAt });
  assert.equal(reply.failures.length, 0, reply.failures.join(' ; '));
  assert.ok(reply.rewound >= 1);
  assert.equal(fs.readFileSync(path.join(project, 'rapport.txt'), 'utf8'), 'Rapport original');
  assert.ok(!fs.existsSync(path.join(project, 'annexe.txt')));
  assert.equal(fs.readFileSync(path.join(project, '.env'), 'utf8'), 'CLE_API=ne-doit-jamais-sortir');
});

test('abandon : toutes les branches supprimées, original jamais touché', { skip }, async () => {
  const other = makeProject('Autre');
  const s = await c.forkBranches({ folder: other, instructions: ['Approche A', 'Approche B'] });
  fs.writeFileSync(path.join(s.branches[0].path, 'rapport.txt'), 'modifié');
  const discarded = await c.discardBranches(s.id);
  assert.equal(discarded.status, 'discarded');
  assert.ok(!fs.existsSync(s.root), 'dossier des branches supprimé');
  assert.equal(fs.readFileSync(path.join(other, 'rapport.txt'), 'utf8'), 'Rapport original');
  const late = await c.submit({ ...mail(`${s.id}/b1`, ''), external_effect: false, op: 'set_value', target: { app: 'notepad.exe' } });
  assert.equal(late.decision, 'deny', 'une branche abandonnée ne peut plus agir');
});

test('limite : pas plus de branches que de places d’agents sur ce PC', { skip }, async () => {
  const { slots } = await c.slots();
  const many = makeProject('Limite');
  const instructions = ['A', 'B', 'C', 'D'].map((x) => `Approche ${x}`);
  if (slots < 4) {
    await assert.rejects(c.forkBranches({ folder: many, instructions }), /branche\(s\) au plus/);
  } else {
    const s = await c.forkBranches({ folder: many, instructions });
    assert.equal(s.branches.length, 4);
    await c.discardBranches(s.id);
  }
  await assert.rejects(c.forkBranches({ folder: many, instructions: [...instructions, 'Approche E'] }), /2 à 4/);
});

test('conservé au redémarrage : les branches et leurs effets simulés survivent', { skip }, async () => {
  const keep = makeProject('Redemarrage');
  const s = await c.forkBranches({ folder: keep, instructions: ['Approche A', 'Approche B'] });
  await c.submit(mail(`${s.id}/b1`, path.join(s.branches[0].path, 'rapport.txt')));
  await sup.stop();
  await sup.start();
  const again = (await c.branchSets()).find((x) => x.id === s.id);
  assert.equal(again.status, 'exploring');
  assert.equal(again.branches[0].simulated.length, 1);
  // Les consignes sont chiffrées sur le disque.
  const db = fs.readFileSync(path.join(dataDir, 'journal-chiffre.db'));
  const wal = path.join(dataDir, 'journal-chiffre.db-wal');
  const raw = Buffer.concat([db, fs.existsSync(wal) ? fs.readFileSync(wal) : Buffer.alloc(0)]);
  assert.ok(!raw.includes('client@example.com'), 'effets simulés chiffrés');
  await c.discardBranches(s.id);
});
