const path = require('path');
const { logger } = require('@librechat/data-schemas');
const { createPgStore, createMemoryStore } = require('./store');
const { createClaudeExecutor, createFakeExecutor } = require('./claude');
const { createOrchestrator, expandPlan } = require('./orchestrator');

/**
 * STELLA — service des missions orchestrées : planification (Claude Opus 5.5), validation globale,
 * exécution par des centaines d'agents (200 par défaut), supervision en direct.
 *
 * Réglages : STELLA_POSTGRES_URI (missions conservées), STELLA_MISSIONS_DIR (livrables),
 * STELLA_MAX_AGENTS (agents simultanés, 200 par défaut), STELLA_MISSIONS_FAKE=1 (exécution simulée).
 */
const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');
const DEFAULT_MAX_AGENTS = Number(process.env.STELLA_MAX_AGENTS) || 200;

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
  const executor = process.env.STELLA_MISSIONS_FAKE === '1' ? createFakeExecutor({ delayMs: 800 }) : createClaudeExecutor();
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
      const { plan, costEur } = await executor.plan({ objective, criteria });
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

module.exports = { createMissionService, DEFAULT_MAX_AGENTS };
