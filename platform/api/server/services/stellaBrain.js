const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { EModelEndpoint } = require('librechat-data-provider');

/**
 * STELLA — modèle principal (« cerveau ») choisi par chaque utilisateur.
 * Le modèle choisi devient directement le cœur du raisonnement de l'agent STELLA : mêmes
 * instructions, mêmes outils (bureau, fichiers, missions…), seul le modèle change. Sans choix,
 * l'agent garde le modèle défini par l'administrateur.
 */

/** Fournisseurs qui ne peuvent pas servir de cerveau (ce ne sont pas des modèles). */
const EXCLUDED = new Set([EModelEndpoint.agents, EModelEndpoint.assistants, EModelEndpoint.azureAssistants, 'gptPlugins']);

const schema = new mongoose.Schema(
  {
    user: { type: String, required: true, unique: true, index: true },
    endpoint: { type: String, required: true },
    model: { type: String, required: true },
  },
  { timestamps: true, collection: 'stella_brains' },
);
const StellaBrain = mongoose.models.StellaBrain || mongoose.model('StellaBrain', schema);

/** Cache court : lu à chaque message, changé rarement. */
const cache = new Map();
const TTL_MS = 30_000;

async function getBrain(userId) {
  if (!userId) return null;
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.brain;
  const doc = await StellaBrain.findOne({ user: userId }).lean();
  const brain = doc ? { endpoint: doc.endpoint, model: doc.model } : null;
  cache.set(userId, { brain, at: Date.now() });
  return brain;
}

async function setBrain(userId, brain) {
  if (brain) {
    await StellaBrain.updateOne({ user: userId }, { $set: { endpoint: brain.endpoint, model: brain.model } }, { upsert: true });
  } else {
    await StellaBrain.deleteOne({ user: userId });
  }
  cache.set(userId, { brain: brain ?? null, at: Date.now() });
}

/** Identifiants des agents STELLA : ceux que référencent les modèles prédéfinis (modelSpecs). */
function stellaAgentIds(appConfig) {
  const ids = new Set();
  for (const spec of appConfig?.modelSpecs?.list ?? []) {
    if (spec?.preset?.endpoint === EModelEndpoint.agents && spec.preset.agent_id) ids.add(spec.preset.agent_id);
  }
  if (process.env.STELLA_AGENT_ID) ids.add(process.env.STELLA_AGENT_ID);
  return ids;
}

/** Modèles proposables comme cerveau, par fournisseur. */
function brainOptions(modelsConfig) {
  return Object.entries(modelsConfig ?? {})
    .filter(([endpoint, models]) => !EXCLUDED.has(endpoint) && Array.isArray(models) && models.length)
    .map(([endpoint, models]) => ({ endpoint, models: [...new Set(models)] }));
}

/**
 * L'agent STELLA avec le cerveau choisi par l'utilisateur. Les réglages propres à l'ancien
 * fournisseur (recherche web d'Anthropic, réflexion…) ne suivent pas : ils seraient refusés.
 */
async function applyBrain(req, agent, deps = { getBrain }) {
  if (!agent || !req?.user?.id) return agent;
  try {
    if (!stellaAgentIds(req.config).has(agent.id)) return agent;
    const brain = await deps.getBrain(req.user.id);
    if (!brain || (brain.endpoint === agent.provider && brain.model === agent.model)) return agent;
    const sameProvider = brain.endpoint === agent.provider;
    const params = sameProvider ? { ...(agent.model_parameters ?? {}) } : {};
    if (!sameProvider && agent.model_parameters?.temperature != null) params.temperature = agent.model_parameters.temperature;
    params.model = brain.model;
    return { ...agent, provider: brain.endpoint, model: brain.model, model_parameters: params };
  } catch (error) {
    logger.warn(`[STELLA] cerveau non appliqué, modèle de l'agent conservé : ${error.message}`);
    return agent;
  }
}

module.exports = { getBrain, setBrain, applyBrain, brainOptions, stellaAgentIds };
