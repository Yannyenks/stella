// Tests du moteur de missions contre un vrai PostgreSQL (schéma isolé par exécution).
// Lancement : STELLA_POSTGRES_URI=... npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createStore } from '../store.mjs';

const base = process.env.STELLA_POSTGRES_URI;
const schema = `missions_test_${randomBytes(6).toString('hex')}`;
let store;
let admin;

before(async () => {
  assert.ok(base, 'STELLA_POSTGRES_URI requis');
  admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(base);
  url.searchParams.set('options', `-c search_path=${schema}`);
  store = createStore(url.toString());
  await store.migrate();
  await store.migrate(); // idempotente
});

after(async () => {
  await store?.close();
  await admin?.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin?.end();
});

const plan = () => ({
  objective: 'Préparer le bilan mensuel',
  successCriteria: ['Tableau des ventes vérifié', 'Rapport PDF produit'],
  steps: [
    { title: 'Collecter les ventes', instructions: 'Lire ventes.csv', agent: 'Analyste' },
    { title: 'Calculer la TVA', instructions: 'Totaux HT, TVA, TTC', agent: 'Comptable', dependsOn: [1] },
    { title: 'Rédiger le rapport', instructions: 'Rapport PDF', dependsOn: [1, 2] },
  ],
});

test('crée une mission avec ses étapes et signale les étapes prêtes', async () => {
  const m = await store.createMission(plan());
  assert.equal(m.status, 'planifiee');
  assert.equal(m.steps.length, 3);
  assert.deepEqual(m.steps.map((s) => s.ready), [true, false, false]);
  assert.deepEqual(m.steps[2].dependsOn, [1, 2]);
});

test('refuse une dépendance vers une étape suivante ou inexistante', async () => {
  await assert.rejects(
    store.createMission({ objective: 'x', steps: [{ title: 'a', dependsOn: [1] }] }),
    /dépendance doit désigner une étape précédente/,
  );
  await assert.rejects(store.createMission({ objective: 'x', steps: [] }), /au moins une étape/);
});

test("refuse de démarrer une étape dont les dépendances ne sont pas réussies", async () => {
  const m = await store.createMission(plan());
  await assert.rejects(store.startStep(m.steps[1].id), /Dépendances non réussies : étape\(s\) 1/);
});

test('refuse de valider une étape sans preuve vérifiée', async () => {
  const m = await store.createMission(plan());
  const s1 = m.steps[0].id;
  await store.startStep(s1);
  await assert.rejects(store.completeStep(s1, { summary: 'fait' }), /aucune preuve vérifiée/);
  await store.addEvidence(s1, { type: 'fichier', description: 'ventes.csv lu', verified: false });
  await assert.rejects(store.completeStep(s1, { summary: 'fait' }), /aucune preuve vérifiée/);
  await store.addEvidence(s1, { type: 'fichier', description: 'ventes.csv relu : 42 lignes', verified: true });
  await store.completeStep(s1, { summary: '42 ventes collectées' });
  const after = await store.getMission(m.id);
  assert.equal(after.steps[0].status, 'reussie');
  assert.equal(after.status, 'en_cours');
  assert.equal(after.steps[1].ready, true);
});

test('refuse la clôture tant qu’une étape est ouverte, puis clôt la mission complète', async () => {
  const m = await store.createMission(plan());
  await assert.rejects(store.completeMission(m.id, { report: 'r' }), /étape\(s\) non terminée\(s\)/);
  for (const step of m.steps) {
    await store.startStep(step.id);
    await store.addEvidence(step.id, { type: 'test', description: 'contrôlé', verified: true });
    await store.completeStep(step.id, { summary: 'ok' });
  }
  await store.completeMission(m.id, { report: 'Bilan livré' });
  const done = await store.getMission(m.id);
  assert.equal(done.status, 'reussie');
  assert.equal(done.report, 'Bilan livré');
  await assert.rejects(store.startStep(done.steps[0].id), /est close/);
  await assert.rejects(store.cancelMission(m.id, { reason: 'trop tard' }), /déjà close/);
  await assert.rejects(store.completeMission(m.id, { report: 'encore' }), /déjà close/);
  assert.equal((await store.getMission(m.id)).status, 'reussie');
  assert.ok(done.recentEvents.some((e) => e.kind === 'cloture'));
});

test('limite les tentatives après des échecs successifs', async () => {
  const m = await store.createMission({ objective: 'x', steps: [{ title: 'fragile', instructions: '' }] });
  const id = m.steps[0].id;
  for (let i = 0; i < 3; i++) {
    await store.startStep(id);
    await store.failStep(id, { reason: `échec ${i + 1}` });
  }
  await assert.rejects(store.startStep(id), /3 tentatives/);
});

test("bloque une étape en attente de l'utilisateur, puis la reprend", async () => {
  const m = await store.createMission({ objective: 'x', steps: [{ title: 'a', instructions: '' }] });
  const id = m.steps[0].id;
  await store.startStep(id);
  await store.blockStep(id, { reason: 'mot de passe nécessaire' });
  assert.equal((await store.getMission(m.id)).status, 'bloquee');
  await store.startStep(id);
  assert.equal((await store.getMission(m.id)).steps[0].status, 'en_cours');
});

test('annule une mission et toutes ses étapes non réussies', async () => {
  const m = await store.createMission(plan());
  await store.cancelMission(m.id, { reason: "demande de l'utilisateur" });
  const c = await store.getMission(m.id);
  assert.equal(c.status, 'annulee');
  assert.ok(c.steps.every((s) => s.status === 'annulee'));
});

test('liste les missions avec leur avancement', async () => {
  const list = await store.listMissions();
  assert.ok(list.length >= 5);
  assert.ok(list.every((m) => typeof m.steps === 'number' && typeof m.done === 'number'));
  const done = await store.listMissions({ status: 'reussie' });
  assert.ok(done.every((m) => m.status === 'reussie'));
});
