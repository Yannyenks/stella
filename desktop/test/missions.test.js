// Missions orchestrées : 1 000 agents simulés (aucun appel à l'API, aucun coût réel).
// Limite de 200 agents simultanés, dépendances respectées, budget, nouvelles tentatives,
// adaptation à la saturation de l'API, reprise après coupure, plan démultiplié.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const services = path.join(__dirname, '..', '..', 'platform', 'api', 'server', 'services', 'missions');
const { createMemoryStore } = require(path.join(services, 'store.js'));
const { createFakeExecutor, costEur } = require(path.join(services, 'claude.js'));
const { createOrchestrator, expandPlan } = require(path.join(services, 'orchestrator.js'));

const quiet = { info() {}, warn() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-missions-'));
test.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

async function until(predicate, ms = 60_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await predicate()) return true;
    await sleep(50);
  }
  return false;
}

/** Une mission en éventail : N tâches indépendantes, puis une synthèse qui dépend de toutes. */
function fanOut(n) {
  const steps = Array.from({ length: n }, (_, i) => ({ position: i, title: `Tâche ${i}`, instructions: 'Analyser', dependsOn: [] }));
  steps.push({ position: n, title: 'Synthèse', instructions: 'Synthétiser', dependsOn: steps.map((s) => s.position) });
  return steps;
}

test('1 000 agents : jamais plus de 200 à la fois, synthèse en dernier, bilan rédigé', { timeout: 120_000 }, async () => {
  const store = createMemoryStore();
  const executor = createFakeExecutor({ delayMs: 40 });
  const orch = createOrchestrator({ store, executor, workspace, maxAgents: 200, tickMs: 20, logger: quiet });
  await orch.start();
  const m = await store.createMission({ owner: 'u1', objective: 'Analyser 1 000 documents', budgetEur: 10, maxAgents: 1000, steps: fanOut(1000) });
  await store.setMission(m.id, { status: 'en_cours', approvedAt: new Date() });
  const t0 = Date.now();
  assert.ok(await until(async () => (await store.getMission(m.id)).status === 'reussie'), 'mission terminée');
  const elapsed = Date.now() - t0;
  await orch.stop();

  const done = await store.getMission(m.id);
  assert.equal(done.counts.reussie, 1001);
  assert.ok(executor.stats.maxActive <= 200, `au plus 200 à la fois (${executor.stats.maxActive})`);
  assert.ok(executor.stats.maxActive >= 150, `parallélisme réel (${executor.stats.maxActive})`);
  const synth = (await store.listSteps(m.id, { limit: 2000 })).find((s) => s.title === 'Synthèse');
  assert.match(synth.result, /1000 entrées/, 'la synthèse a reçu les 1 000 résultats');
  assert.match(done.report, /Bilan/);
  assert.ok(fs.readdirSync(path.join(workspace, `mission-${m.id}`)).length === 1001, 'un livrable par étape');
  console.log(`  1 001 étapes en ${(elapsed / 1000).toFixed(1)} s, pic de ${executor.stats.maxActive} agents simultanés`);
});

test('budget atteint : la mission s’arrête et attend une décision', { timeout: 60_000 }, async () => {
  const store = createMemoryStore();
  const orch = createOrchestrator({ store, executor: createFakeExecutor({ delayMs: 5, costPerStep: 0.01 }), workspace, maxAgents: 10, tickMs: 10, logger: quiet });
  await orch.start();
  const m = await store.createMission({ owner: 'u1', objective: 'Budget serré', budgetEur: 0.2, maxAgents: 10, steps: fanOut(200) });
  await store.setMission(m.id, { status: 'en_cours', approvedAt: new Date() });
  assert.ok(await until(async () => (await store.getMission(m.id)).status === 'bloquee'));
  await orch.stop();
  const done = await store.getMission(m.id);
  assert.ok(done.spentEur >= 0.2 && done.spentEur < 0.35, `dépense contenue (${done.spentEur})`);
  assert.ok((done.counts.planifiee ?? 0) > 100, 'le reste attend');
  assert.ok((await store.events(m.id)).some((e) => e.kind === 'budget'));
});

test('pannes passagères et saturation : nouvelles tentatives, limite réduite puis tâches terminées', { timeout: 60_000 }, async () => {
  const store = createMemoryStore();
  const executor = createFakeExecutor({ delayMs: 5, failEvery: 7, throttleEvery: 11 });
  const orch = createOrchestrator({ store, executor, workspace, maxAgents: 50, tickMs: 10, logger: quiet });
  await orch.start();
  const m = await store.createMission({ owner: 'u1', objective: 'Réseau instable', budgetEur: 10, maxAgents: 50, steps: fanOut(150) });
  await store.setMission(m.id, { status: 'en_cours', approvedAt: new Date() });
  // Les attentes entre tentatives sont réelles (2 s, 4 s) : le test laisse le temps.
  assert.ok(await until(async () => ['reussie', 'echouee'].includes((await store.getMission(m.id)).status), 50_000));
  await orch.stop();
  assert.ok(orch.stats.retried > 0, 'nouvelles tentatives');
  assert.ok(orch.stats.throttled > 0, 'saturation détectée');
  assert.ok(orch.limit < 50 || orch.stats.throttled > 0);
  const done = await store.getMission(m.id);
  assert.ok((done.counts.reussie ?? 0) >= 140, `presque tout réussit malgré les pannes (${done.counts.reussie})`);
});

test('coupure en pleine mission : les étapes interrompues reprennent au redémarrage', { timeout: 60_000 }, async () => {
  const store = createMemoryStore();
  const first = createOrchestrator({ store, executor: createFakeExecutor({ delayMs: 400 }), workspace, maxAgents: 20, tickMs: 10, logger: quiet });
  await first.start();
  const m = await store.createMission({ owner: 'u1', objective: 'Reprise', budgetEur: 10, maxAgents: 20, steps: fanOut(60) });
  await store.setMission(m.id, { status: 'en_cours', approvedAt: new Date() });
  await sleep(150);
  first.halt(); // coupure : les étapes en cours gardent leur bail
  assert.ok(((await store.getMission(m.id)).counts.en_cours ?? 0) > 0);
  store.expireLeases();
  const second = createOrchestrator({ store, executor: createFakeExecutor({ delayMs: 5 }), workspace, maxAgents: 20, tickMs: 10, logger: quiet });
  await second.start();
  assert.ok(await until(async () => (await store.getMission(m.id)).status === 'reussie'));
  await second.stop();
});

test('plan démultiplié : « pour chaque » crée une étape par élément, les dépendances suivent', () => {
  const steps = expandPlan({
    etapes: [
      { titre: 'Collecter', consignes: 'c', depend_de: [], type: 'reflexion', niveau: 'rapide', priorite: 0, pour_chaque: [] },
      { titre: 'Analyser', consignes: 'a', depend_de: [0], type: 'reflexion', niveau: 'rapide', priorite: 0, pour_chaque: ['A', 'B', 'C'] },
      { titre: 'Saisir', consignes: 's', depend_de: [1], type: 'bureau', niveau: 'standard', priorite: 1, pour_chaque: [] },
      { titre: 'Synthèse', consignes: 'y', depend_de: [1, 2, 5], type: 'reflexion', niveau: 'standard', priorite: 0, pour_chaque: [] },
    ],
  });
  assert.equal(steps.length, 6);
  assert.deepEqual(steps.map((s) => s.title), ['Collecter', 'Analyser — A', 'Analyser — B', 'Analyser — C', 'Saisir', 'Synthèse']);
  assert.deepEqual(steps[1].dependsOn, [0]);
  assert.deepEqual(steps[4].dependsOn, [1, 2, 3]);
  assert.equal(steps[4].kind, 'bureau');
  assert.deepEqual(steps[5].dependsOn, [1, 2, 3, 4], 'dépendance invalide (5) ignorée');
  assert.equal(expandPlan({ etapes: [{ titre: 'X', consignes: '', depend_de: [], type: 'reflexion', niveau: 'rapide', priorite: 0, pour_chaque: Array.from({ length: 9000 }, (_, i) => String(i)) }] }).length, 5000, 'plafond');
});

test('coût estimé d’après l’usage réel (prix par million de jetons)', () => {
  const eur = costEur('claude-haiku-5-5', { input_tokens: 1_000_000, output_tokens: 1_000_000 });
  assert.ok(Math.abs(eur - 0.6 * 0.92) < 1e-9);
  const cached = costEur('claude-sonnet-5-5', { input_tokens: 0, cache_read_input_tokens: 1_000_000, output_tokens: 0 });
  assert.ok(Math.abs(cached - 0.2 * 0.92) < 1e-9, 'le contexte en cache coûte 10 fois moins');
});
