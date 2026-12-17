// Cerveau de Stella : le modèle principal choisi par l'utilisateur conduit aussi ses missions.
// Serveur au format OpenAI simulé (déterministe), puis vrai modèle local si Ollama est présent.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');

const services = path.join(__dirname, '..', '..', 'platform', 'api', 'server', 'services', 'missions');
const { createFakeExecutor } = require(path.join(services, 'claude.js'));
const { createCompatibleExecutor } = require(path.join(services, 'compatible.js'));
const { createBrainRouter } = require(path.join(services, 'index.js'));

let server;
let baseURL;
const seen = [];
test.before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const payload = JSON.parse(body);
      seen.push({ auth: req.headers.authorization, ...payload });
      const json = payload.response_format?.type === 'json_object';
      // Plan volontairement incomplet (champs oubliés, dépendance impossible) : il doit être réparé.
      const content = json
        ? JSON.stringify({ etapes: [{ titre: 'Lister les clients' }, { titre: 'Synthèse', depend_de: [0, 7] }] })
        : `Fait : ${payload.messages.at(-1).content.split('\n')[0]}`;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 12, completion_tokens: 5 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseURL = `http://127.0.0.1:${server.address().port}/v1`;
});
test.after(() => server.close());

const mission = { objective: 'Relancer les clients', criteria: [], owner: 'u1' };

test('le cerveau choisi conduit plan, étapes et bilan ; Claude reste le défaut', async () => {
  const claude = { ...createFakeExecutor({ delayMs: 1 }), marque: 'claude' };
  const brains = { u1: { endpoint: 'Ollama', model: 'qwen-test' }, u2: { endpoint: 'anthropic', model: 'claude-sonnet-5-5' } };
  const router = createBrainRouter({
    claude,
    getBrain: async (owner) => brains[owner] ?? null,
    resolveEndpoint: async () => ({ baseURL, apiKey: 'ollama' }),
  });
  assert.equal(await router.forOwner('u3'), claude, 'sans choix : Claude');
  assert.equal(await router.forOwner('u2'), claude, 'modèle Claude choisi : exécuteur Claude');

  const { plan, costEur } = await router.plan({ owner: 'u1', objective: mission.objective });
  assert.equal(costEur, 0);
  assert.deepEqual(plan.etapes.map((e) => e.titre), ['Lister les clients', 'Synthèse']);
  assert.deepEqual(plan.etapes[1].depend_de, [0], 'dépendance impossible retirée');
  assert.equal(plan.etapes[0].type, 'reflexion');

  const step = await router.run({ mission, step: { title: 'Lister les clients', instructions: 'Lister' }, inputs: [] });
  assert.match(step.result, /^Fait : Étape : Lister les clients/);
  assert.equal(step.model, 'qwen-test');
  const report = await router.report({ mission, results: [{ title: 'Lister', result: 'ok' }] });
  assert.ok(report.report.length > 0);
  assert.ok(seen.every((r) => r.model === 'qwen-test' && r.auth === 'Bearer ollama'), 'toutes les requêtes au modèle choisi');
});

test('erreurs du fournisseur : clé refusée définitive, saturation réessayable', async () => {
  const failing = (status) => async () => ({ ok: false, status, text: async () => 'non' });
  await assert.rejects(createCompatibleExecutor({ baseURL, model: 'm', fetchImpl: failing(401) }).run({ mission, step: { title: 't' }, inputs: [] }), (e) => e.retryable === false);
  await assert.rejects(createCompatibleExecutor({ baseURL, model: 'm', fetchImpl: failing(429) }).run({ mission, step: { title: 't' }, inputs: [] }), (e) => e.retryable && e.throttle);
  await assert.rejects(createCompatibleExecutor({ baseURL: 'http://127.0.0.1:9/v1', model: 'm' }).run({ mission, step: { title: 't' }, inputs: [] }), (e) => e.retryable === true);
});

test('vrai modèle local (Ollama) : un plan exploitable', { timeout: 300_000 }, async (t) => {
  const tags = await fetch('http://127.0.0.1:11434/api/tags').then((r) => r.json()).catch(() => null);
  const model = tags?.models?.map((m) => m.name).find((n) => /qwen/i.test(n));
  if (!model) return t.skip('Ollama ou Qwen absent');
  const local = createCompatibleExecutor({ baseURL: 'http://127.0.0.1:11434/v1', apiKey: 'ollama', model, local: true });
  const t0 = Date.now();
  const { plan } = await local.plan({ objective: 'Préparer une note de synthèse sur trois fournisseurs de ciment au Cameroun' });
  console.log(`  ${model} : ${plan.etapes.length} étapes en ${Date.now() - t0} ms`);
  assert.ok(plan.etapes.length >= 1);
});

test('agent STELLA : le modèle principal remplace son modèle, les autres agents sont intacts', async () => {
  const { applyBrain, brainOptions } = require(path.join(services, '..', 'stellaBrain.js'));
  const req = { user: { id: 'u1' }, config: { modelSpecs: { list: [{ name: 'stella', preset: { endpoint: 'agents', agent_id: 'agent_stella' } }] } } };
  const stella = { id: 'agent_stella', provider: 'anthropic', model: 'claude-opus-5-5', model_parameters: { web_search: true, temperature: 0.4 }, tools: ['bureau'] };
  const getBrain = async () => ({ endpoint: 'Ollama', model: 'qwen2.5-stella:3b' });
  const swapped = await applyBrain(req, stella, { getBrain });
  assert.equal(swapped.provider, 'Ollama');
  assert.equal(swapped.model, 'qwen2.5-stella:3b');
  assert.deepEqual(swapped.tools, ['bureau'], 'mêmes outils');
  assert.deepEqual(swapped.model_parameters, { temperature: 0.4, model: 'qwen2.5-stella:3b', maxContextTokens: 32768 }, 'réglages Anthropic non transmis, fenêtre réelle du modèle');
  assert.equal(stella.model, 'claude-opus-5-5', 'agent d’origine non modifié');
  const other = { id: 'agent_autre', provider: 'anthropic', model: 'claude-opus-5-5' };
  assert.equal(await applyBrain(req, other, { getBrain }), other);
  assert.equal((await applyBrain(req, stella, { getBrain: async () => null })).model, 'claude-opus-5-5', 'sans choix : modèle de l’agent');
  assert.equal(await applyBrain(req, stella, { getBrain: async () => { throw new Error('base indisponible'); } }), stella, 'panne : modèle de l’agent');
  assert.deepEqual(brainOptions({ agents: ['x'], anthropic: ['claude-opus-5-5'], Ollama: ['qwen'], vide: [] }).map((o) => o.endpoint), ['anthropic', 'Ollama']);
});

test('relève : crédits Claude épuisés → le suivant prend la main, puis le principal revient', async () => {
  const brain = require(path.join(services, '..', 'stellaBrain.js'));
  const req = { user: { id: 'u9' }, config: { modelSpecs: { list: [{ preset: { endpoint: 'agents', agent_id: 'agent_stella' } }] } } };
  const stella = { id: 'agent_stella', provider: 'anthropic', model: 'claude-opus-5-5', model_parameters: {} };
  const chosen = { endpoint: 'anthropic', model: 'claude-sonnet-5-5', fallbacks: [{ endpoint: 'NVIDIA', model: 'nvidia/nemotron-relai-test' }, { endpoint: 'Ollama', model: 'qwen2.5-stella:3b' }] };
  const getBrain = async () => chosen;

  let agent = await brain.applyBrain(req, stella, { getBrain });
  assert.equal(agent.model, 'claude-sonnet-5-5');
  // Erreur réelle d'Anthropic quand le solde est vide.
  const failure = brain.reportBrainFailure(agent, Object.assign(new Error('Your credit balance is too low to access the Anthropic API.'), { status: 400 }));
  assert.equal(failure.reason, 'crédits épuisés');
  agent = await brain.applyBrain(req, stella, { getBrain });
  assert.equal(agent.provider, 'NVIDIA', 'relève 1');
  assert.equal(brain.reportBrainFailure(agent, Object.assign(new Error('Unauthorized'), { status: 401 })).reason, 'clé refusée');
  agent = await brain.applyBrain(req, stella, { getBrain });
  assert.equal(agent.model, 'qwen2.5-stella:3b', 'relève 2');
  // Une requête refusée pour son contenu ne déclenche pas de relève.
  assert.equal(brain.classifyFailure(Object.assign(new Error('prompt too long'), { status: 400 })), null);
  const health = brain.healthOf(brain.chainFor(chosen, { endpoint: 'anthropic', model: 'claude-opus-5-5' }));
  assert.equal(health.active.model, 'qwen2.5-stella:3b');
  assert.deepEqual(health.down.map((d) => d.reason), ['crédits épuisés', 'clé refusée']);
});

test('missions : la relève passe au modèle suivant quand le premier est durablement en panne', async () => {
  const health = require(path.join(services, '..', 'stellaBrain.js'));
  const claude = {
    models: {},
    async run() {
      throw Object.assign(new Error('requête refusée : Your credit balance is too low'), { retryable: false });
    },
  };
  const router = createBrainRouter({
    claude,
    health,
    getBrain: async () => ({ endpoint: 'anthropic', model: 'claude-opus-5-5', fallbacks: [{ endpoint: 'Ollama', model: 'qwen-relai-missions' }] }),
    resolveEndpoint: async () => ({ baseURL, apiKey: 'ollama' }),
  });
  const out = await router.run({ mission: { ...mission, owner: 'm1' }, step: { title: 'Étape relayée' }, inputs: [] });
  assert.equal(out.model, 'qwen-relai-missions');
  assert.match(out.result, /Étape relayée/);
});

test('modèle qui ne répond plus (sans erreur) : écarté par la vérification, la relève prend la main', async () => {
  const brain = require(path.join(services, '..', 'stellaBrain.js'));
  const stella = { id: 'agent_stella', provider: 'NVIDIA-reserve', model: 'nvidia/ultra-muet-test', model_parameters: {} };
  const req = { user: { id: 'p1' }, body: { text: 'Analyse la trésorerie du trimestre' }, config: { modelSpecs: { list: [{ preset: { endpoint: 'agents', agent_id: 'agent_stella' } }] } } };
  const silent = (_url, init) =>
    new Promise((_resolve, reject) => {
      const keep = setTimeout(() => {}, 10_000);
      init.signal.addEventListener('abort', () => (clearTimeout(keep), reject(init.signal.reason)));
    });
  const result = await brain.probeModel({ endpoint: 'NVIDIA-reserve', model: 'nvidia/ultra-muet-test' }, 'p1', {
    resolve: async () => ({ baseURL: 'http://127.0.0.1:9/v1', apiKey: 'x' }),
    fetchImpl: silent,
    timeoutMs: 50,
  });
  assert.equal(result.ok, false);
  const next = await brain.applyBrain(req, stella, { getBrain: async () => null });
  assert.notEqual(next.model, 'nvidia/ultra-muet-test', 'le modèle muet est écarté');
  const ok = await brain.probeModel({ endpoint: 'NVIDIA', model: 'qwen-ok-test' }, 'p1', {
    resolve: async () => ({ baseURL: 'http://x/v1', apiKey: 'x' }),
    fetchImpl: async () => ({ ok: true, status: 200 }),
  });
  assert.equal(ok.ok, true);
});
