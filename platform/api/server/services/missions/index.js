const path = require('path');
const { logger } = require('@librechat/data-schemas');
const { createPgStore, createMemoryStore } = require('./store');
const { createClaudeExecutor, createFakeExecutor, ExecutorError } = require('./claude');
const { createOrchestrator, expandPlan } = require('./orchestrator');
const { createCompatibleExecutor } = require('./compatible');

/**
 * STELLA — service des missions orchestrées : planification (Claude Opus 5.5), validation globale,
 * exécution par des centaines d'agents (200 par défaut), supervision en direct.
 *
 * Réglages : STELLA_POSTGRES_URI (missions conservées), STELLA_MISSIONS_DIR (livrables),
 * STELLA_MAX_AGENTS (agents simultanés, 200 par défaut), STELLA_MISSIONS_FAKE=1 (exécution simulée).
 */
const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');
const DEFAULT_MAX_AGENTS = Number(process.env.STELLA_MAX_AGENTS) || 200;
const LOCAL_ENDPOINTS = new Set(['ollama']);

/**
 * Exécuteur qui suit le cerveau choisi par le commanditaire de la mission, avec sa relève :
 * Claude (niveaux Opus, Sonnet, Haiku) quand un modèle Claude est en tête ou par défaut, sinon le
 * modèle choisi (Ollama en local, NVIDIA Nemotron, DeepSeek, Mistral…). Si un modèle échoue pour
 * une raison durable (crédits, clé, service injoignable), l'appel passe au suivant de la relève.
 */
function createBrainRouter({ claude, getBrain, resolveEndpoint, health = require('../stellaBrain') }) {
  const cache = new Map();
  const CLAUDE = { endpoint: 'anthropic', model: 'claude' };

  async function executorFor(brain, owner) {
    if (brain.endpoint === 'anthropic') return claude;
    const key = `${owner}:${brain.endpoint}:${brain.model}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.executor;
    const { baseURL, apiKey } = await resolveEndpoint(brain.endpoint, owner);
    const executor = createCompatibleExecutor({ baseURL, apiKey, model: brain.model, local: LOCAL_ENDPOINTS.has(brain.endpoint.toLowerCase()) });
    cache.set(key, { executor, at: Date.now() });
    return executor;
  }

  /** Modèles à essayer, dans l'ordre : disponibles d'abord, mis de côté en dernier recours. */
  async function chainOf(owner) {
    const chosen = owner ? await getBrain(owner).catch(() => null) : null;
    const chain = health.chainFor(chosen, CLAUDE).map((b) => (b.endpoint === 'anthropic' ? CLAUDE : b));
    const unique = chain.filter((b, i) => chain.findIndex((c) => c.endpoint === b.endpoint && c.model === b.model) === i);
    const up = unique.filter((b) => !health.healthOf([b]).down.length);
    return [...up, ...unique.filter((b) => !up.includes(b))];
  }

  async function withRelay(owner, call) {
    let lastError;
    for (const brain of await chainOf(owner)) {
      let executor;
      try {
        executor = await executorFor(brain, owner);
      } catch (error) {
        lastError = new ExecutorError(error.message, { retryable: false });
        continue;
      }
      try {
        return await call(executor);
      } catch (error) {
        lastError = error;
        // Panne durable de ce modèle : le suivant prend le relais ; sinon l'orchestrateur réessaie.
        const failure = health.markDown(brain, error);
        if (!failure || failure.ms < 2 * 60_000) throw error;
      }
    }
    throw lastError ?? new ExecutorError('aucun modèle disponible', { retryable: false });
  }

  return {
    models: claude.models,
    forOwner: async (owner) => executorFor((await chainOf(owner))[0], owner),
    plan: (args) => withRelay(args.owner, (e) => e.plan(args)),
    run: (args) => withRelay(args.mission?.owner, (e) => e.run(args)),
    report: (args) => withRelay(args.mission?.owner, (e) => e.report(args)),
  };
}

/** Adresse et clé d'un fournisseur au format OpenAI, comme pour une conversation. */
async function resolveEndpoint(endpoint, userId) {
  const { getCustomEndpointConfig } = require('@librechat/api');
  const { extractEnvVariable } = require('librechat-data-provider');
  const { getAppConfig } = require('~/server/services/Config');
  const db = require('~/models');
  const config = getCustomEndpointConfig({ endpoint, appConfig: await getAppConfig({ baseOnly: true }) });
  if (!config) throw new Error(`fournisseur inconnu : ${endpoint}`);
  let apiKey = extractEnvVariable(config.apiKey ?? '');
  let baseURL = extractEnvVariable(config.baseURL ?? '');
  if (apiKey === 'user_provided' || baseURL === 'user_provided') {
    const values = await db.getUserKeyValues({ userId, name: endpoint });
    if (apiKey === 'user_provided') apiKey = values?.apiKey;
    if (baseURL === 'user_provided') baseURL = values?.baseURL;
  }
  if (!baseURL) throw new Error(`adresse de ${endpoint} absente`);
  if (!apiKey) throw new Error(`clé ${endpoint} absente : saisissez-la dans STELLA`);
  return { baseURL, apiKey };
}

function createMissionService({ publish }) {
  let store;
  if (process.env.STELLA_POSTGRES_URI) {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: process.env.STELLA_POSTGRES_URI, max: 10 });
    pool.on('error', (error) => logger.warn(`[missions] PostgreSQL : ${error.message}`));
    store = createPgStore(pool);
  } else {
    logger.warn('[missions] STELLA_POSTGRES_URI absent : missions gardées en mémoire (perdues au redémarrage)');
    store = createMemoryStore();
  }
  const executor =
    process.env.STELLA_MISSIONS_FAKE === '1'
      ? createFakeExecutor({ delayMs: 800 })
      : createBrainRouter({ claude: createClaudeExecutor(), getBrain: require('~/server/services/stellaBrain').getBrain, resolveEndpoint });
  const workspace = process.env.STELLA_MISSIONS_DIR || path.join(ROOT, 'workspace', 'missions');

  // Notifications en direct : seulement au commanditaire de la mission (et à l'administrateur).
  const lastPublished = new Map();
  const notify = (mission, data) => {
    const key = `${mission.id}:${data.mission ?? ''}`;
    const now = Date.now();
    if (!data.mission && now - (lastPublished.get(key) ?? 0) < 250) return; // au plus 4 par seconde
    lastPublished.set(key, now);
    publish('mission', { id: mission.id, ...data }, (viewer) => viewer.admin || viewer.userId === mission.owner);
  };

  const orchestrator = createOrchestrator({ store, executor, workspace, publish: notify, maxAgents: DEFAULT_MAX_AGENTS, logger });
  let started = false;

  return {
    store,
    orchestrator,
    async start() {
      if (started) return;
      started = true;
      try {
        await orchestrator.start();
        logger.info(`[missions] orchestrateur prêt (${DEFAULT_MAX_AGENTS} agents simultanés au plus)`);
      } catch (error) {
        started = false;
        logger.warn(`[missions] orchestrateur non démarré : ${error.message}`);
      }
    },
    stop: () => orchestrator.stop(),

    /** Planifie une mission ; elle attend la validation globale de son commanditaire. */
    async plan({ owner, objective, criteria = [], budgetEur = 5, maxAgents = DEFAULT_MAX_AGENTS }) {
      const { plan, costEur } = await executor.plan({ owner, objective, criteria });
      const steps = expandPlan(plan);
      const mission = await store.createMission({ owner, objective, criteria, budgetEur, maxAgents, steps });
      if (costEur) await store.addSpend(mission.id, costEur);
      await store.event(mission.id, 'plan', `${steps.length} étapes proposées, en attente de validation`);
      return store.getMission(mission.id);
    },

    /** Création directe à partir d'un plan déjà établi (par Stella dans la conversation). */
    async create({ owner, objective, criteria = [], budgetEur = 5, maxAgents = DEFAULT_MAX_AGENTS, plan }) {
      const steps = expandPlan(plan);
      const mission = await store.createMission({ owner, objective, criteria, budgetEur, maxAgents, steps });
      await store.event(mission.id, 'plan', `${steps.length} étapes proposées par Stella, en attente de validation`);
      return store.getMission(mission.id);
    },

    /** Validation globale : périmètre, budget et nombre d'agents approuvés une fois pour toute la mission. */
    async approve(id, user, { scope = {}, budgetEur, maxAgents } = {}) {
      const fields = { status: 'en_cours', approvedAt: new Date(), approvedBy: String(user.id), scope };
      if (Number.isFinite(budgetEur) && budgetEur > 0) fields.budgetEur = budgetEur;
      if (Number.isInteger(maxAgents) && maxAgents > 0) fields.maxAgents = Math.min(maxAgents, 5000);
      await store.setMission(id, fields);
      await store.event(id, 'validation', `Mission validée par ${user.name || user.email || user.id}`);
      orchestrator.tick();
      return store.getMission(id);
    },

    async setStatus(id, status, detail) {
      if (status === 'annulee') await store.cancelPending(id);
      await store.setMission(id, { status });
      await store.event(id, status, detail);
      return store.getMission(id);
    },
  };
}

module.exports = { createMissionService, createBrainRouter, resolveEndpoint, DEFAULT_MAX_AGENTS };
