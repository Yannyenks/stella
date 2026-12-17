const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { EModelEndpoint } = require('librechat-data-provider');
const { difficulty } = require('./stellaRouting');

/**
 * STELLA — modèle principal (« cerveau ») choisi par chaque utilisateur.
 * Le modèle choisi devient directement le cœur du raisonnement de l'agent STELLA : mêmes
 * instructions, mêmes outils (bureau, fichiers, missions…), seul le modèle change. Sans choix,
 * l'agent garde le modèle défini par l'administrateur.
 *
 * Relève : l'utilisateur peut ranger des modèles de secours. Un modèle qui échoue pour une raison
 * durable (crédits épuisés, clé refusée, modèle retiré, service injoignable) est mis de côté
 * quelques minutes et le suivant prend le relais au message suivant ; il revient tout seul ensuite.
 */

/** Fournisseurs qui ne peuvent pas servir de cerveau (ce ne sont pas des modèles). */
const EXCLUDED = new Set([EModelEndpoint.agents, EModelEndpoint.assistants, EModelEndpoint.azureAssistants, 'gptPlugins']);

const schema = new mongoose.Schema(
  {
    user: { type: String, required: true, unique: true, index: true },
    endpoint: { type: String, required: true },
    model: { type: String, required: true },
    fallbacks: { type: [{ endpoint: String, model: String, _id: false }], default: [] },
    // Modèle rapide : prend les demandes simples (salutations, questions courtes, ordres directs).
    rapide: { type: { endpoint: String, model: String, _id: false }, default: null },
  },
  { timestamps: true, collection: 'stella_brains' },
);
const StellaBrain = mongoose.models.StellaBrain || mongoose.model('StellaBrain', schema);

const MAX_FALLBACKS = 3;

/** Fournisseurs intégrés : la plateforme connaît leurs fenêtres et leurs réglages propres. */
const NATIVE_PROVIDERS = new Set(['anthropic', 'openAI', 'azureOpenAI', 'google', 'bedrock']);

/** Fenêtre de contexte (jetons) des modèles que la plateforme ne connaît pas. */
const CONTEXT_WINDOWS = [
  [/qwen2\.5-stella/i, 32_768],
  [/qwen4|qwen3/i, 262_144],
  [/nemotron/i, 131_072],
  [/kimi/i, 262_144],
  [/mistral-large/i, 131_072],
  [/glm/i, 131_072],
  [/deepseek/i, 131_072],
];
function contextWindowOf({ endpoint, model }) {
  const known = CONTEXT_WINDOWS.find(([re]) => re.test(model));
  if (known) return known[1];
  // Modèle local inconnu : fenêtre prudente ; modèle distant inconnu : fenêtre courante des modèles récents.
  return /ollama/i.test(endpoint) ? 32_768 : 128_000;
}

/** Modèles mis de côté après un échec : clé « fournisseur/modèle » → { jusqu'à, motif }. */
const down = new Map();
const idOf = (b) => `${b.endpoint}/${b.model}`;
const isUp = (b) => (down.get(idOf(b))?.until ?? 0) <= Date.now();

/**
 * Échec d'un modèle : durable (crédits, clé, modèle introuvable, service injoignable) → 10 min
 * de côté ; saturation ou panne passagère → 1 min. Renvoie le motif retenu, ou null si l'échec ne
 * justifie pas de relève (requête annulée, contenu refusé…).
 */
function classifyFailure(error) {
  const status = Number(error?.status ?? error?.response?.status ?? error?.statusCode ?? NaN);
  const text = `${error?.message ?? ''} ${error?.error?.message ?? ''} ${error?.cause?.code ?? error?.code ?? ''}`.toLowerCase();
  if (/cr[eé]dit|billing|insufficient|quota|balance|payment/.test(text) || status === 402) return { reason: 'crédits épuisés', ms: 60 * 60_000 };
  if (status === 401 || status === 403 || /invalid.*(api[_ ]?key|x-api-key)|unauthori[sz]ed|authentication|cl[eé] (api )?(claude )?(invalide|refus[eé]e|absente)|cl[eé] refus/.test(text)) return { reason: 'clé refusée', ms: 10 * 60_000 };
  if (status === 404 || /model.*(not found|does not exist|not available)/.test(text)) return { reason: 'modèle introuvable', ms: 10 * 60_000 };
  if (/econnrefused|enotfound|fetch failed|socket hang up|etimedout|network|injoignable|connexion .* impossible/.test(text)) return { reason: 'service injoignable', ms: 2 * 60_000 };
  if (status === 429 || status === 529 || status >= 500) return { reason: status === 429 ? 'saturé' : 'panne passagère', ms: 60_000 };
  return null;
}

function markDown(brain, error) {
  const failure = classifyFailure(error);
  if (!brain || !failure) return null;
  down.set(idOf(brain), { until: Date.now() + failure.ms, reason: failure.reason });
  logger.warn(`[STELLA] ${idOf(brain)} mis de côté ${Math.round(failure.ms / 1000)} s (${failure.reason}) : le modèle suivant prend le relais`);
  return failure;
}

/** Ordre de relève : choix principal, secours rangés, puis modèle de l'agent. Le premier disponible. */
/**
 * Relève de la plateforme, après celle de l'utilisateur : STELLA répond même sans réglage quand le
 * modèle de l'agent tombe (crédits épuisés…). STELLA_FALLBACKS (« Fournisseur:modèle,… ») la
 * remplace ; sinon : Qwen 4 sur chaque clé NVIDIA configurée, puis le modèle local.
 */
function platformFallbacks(env = process.env) {
  if (env.STELLA_FALLBACKS != null) {
    return env.STELLA_FALLBACKS.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => ({ endpoint: s.slice(0, s.indexOf(':')), model: s.slice(s.indexOf(':') + 1) }))
      .filter((b) => b.endpoint && b.model);
  }
  const out = [];
  if (env.NVIDIA_KEY_RAISONNEMENT) out.push({ endpoint: 'NVIDIA', model: 'qwen/qwen4-35b-a3b' });
  if (env.NVIDIA_KEY_RAISONNEMENT_2) out.push({ endpoint: 'NVIDIA-reserve', model: 'qwen/qwen4-35b-a3b' });
  out.push({ endpoint: 'Ollama', model: 'qwen2.5-stella:3b' });
  return out;
}

/** Modèle rapide de la plateforme pour les demandes simples (STELLA_RAPIDE=« Fournisseur:modèle », vide pour aucun). */
function platformFast(env = process.env) {
  if (env.STELLA_RAPIDE != null) {
    const s = env.STELLA_RAPIDE.trim();
    return s.includes(':') ? { endpoint: s.slice(0, s.indexOf(':')), model: s.slice(s.indexOf(':') + 1) } : null;
  }
  return env.NVIDIA_KEY_RAISONNEMENT ? { endpoint: 'NVIDIA-rapide', model: 'qwen/qwen4-35b-a3b' } : null;
}

function chainFor(brain, agentDefault, extra = platformFallbacks()) {
  const chain = [];
  const seen = new Set();
  for (const b of [brain, ...(brain?.fallbacks ?? []), agentDefault, ...extra]) {
    if (b?.endpoint && b?.model && !seen.has(idOf(b))) {
      seen.add(idOf(b));
      chain.push({ endpoint: b.endpoint, model: b.model });
    }
  }
  return chain;
}

function pick(chain) {
  return chain.find(isUp) ?? chain[0] ?? null;
}

/**
 * Vérification de disponibilité : un modèle saturé peut ne jamais répondre, sans erreur, et la
 * relève (déclenchée par les erreurs) ne joue pas. Les modèles utilisés récemment reçoivent donc
 * toutes les 90 s une toute petite demande ; sans réponse en 20 s, ils sont mis de côté 5 min et le
 * suivant de la relève prend la main AVANT qu'un message reste bloqué. Fournisseurs au format
 * OpenAI seulement (les fournisseurs intégrés signalent leurs pannes par des erreurs).
 */
const PROBE_EVERY_MS = 90_000;
const PROBE_TIMEOUT_MS = 20_000;
const watched = new Map();
let prober = null;

function watch(brain, userId) {
  if (!brain || NATIVE_PROVIDERS.has(brain.endpoint)) return;
  const fresh = !watched.has(idOf(brain));
  watched.set(idOf(brain), { brain, userId, at: Date.now() });
  // Nouveau modèle en service : vérifié tout de suite, sans attendre le prochain tour.
  if (fresh && process.env.NODE_ENV !== 'test') {
    const { resolveEndpoint } = require('./missions');
    probeModel(brain, userId, { resolve: resolveEndpoint }).catch(() => undefined);
  }
  if (!prober && process.env.NODE_ENV !== 'test') {
    prober = setInterval(() => probeAll().catch(() => undefined), PROBE_EVERY_MS);
    prober.unref?.();
  }
}

async function probeModel(brain, userId, { resolve, fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const { baseURL, apiKey } = await resolve(brain.endpoint, userId);
  const t0 = Date.now();
  try {
    const response = await fetchImpl(`${String(baseURL).replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: brain.model, messages: [{ role: 'user', content: 'OK' }], max_tokens: 1, stream: false }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) return { ok: true, ms: Date.now() - t0 };
    const error = Object.assign(new Error(`statut ${response.status}`), { status: response.status });
    return { ok: false, failure: markDown(brain, error) };
  } catch (error) {
    // Aucune réponse à temps : le modèle est traité comme saturé.
    down.set(idOf(brain), { until: Date.now() + 5 * 60_000, reason: 'ne répond pas' });
    logger.warn(`[STELLA] ${idOf(brain)} ne répond pas en ${PROBE_TIMEOUT_MS / 1000} s : mis de côté 5 min, la relève prend la main`);
    return { ok: false, timeout: error?.name === 'TimeoutError' };
  }
}

async function probeAll() {
  const { resolveEndpoint } = require('./missions');
  for (const [key, entry] of watched) {
    if (Date.now() - entry.at > 30 * 60_000) {
      watched.delete(key);
      continue;
    }
    await probeModel(entry.brain, entry.userId, { resolve: resolveEndpoint }).catch(() => undefined);
  }
}

/** État de la relève pour l'interface : modèle en service et modèles mis de côté. */
function healthOf(chain) {
  return {
    active: pick(chain),
    down: chain.filter((b) => !isUp(b)).map((b) => ({ ...b, reason: down.get(idOf(b)).reason, until: down.get(idOf(b)).until })),
  };
}

/** Cache court : lu à chaque message, changé rarement. */
const cache = new Map();
const TTL_MS = 30_000;

async function getBrain(userId) {
  if (!userId) return null;
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.brain;
  const doc = await StellaBrain.findOne({ user: userId }).lean();
  const brain = doc
    ? {
        endpoint: doc.endpoint,
        model: doc.model,
        fallbacks: (doc.fallbacks ?? []).map(({ endpoint, model }) => ({ endpoint, model })),
        rapide: doc.rapide?.endpoint && doc.rapide?.model ? { endpoint: doc.rapide.endpoint, model: doc.rapide.model } : null,
      }
    : null;
  cache.set(userId, { brain, at: Date.now() });
  return brain;
}

async function setBrain(userId, brain) {
  if (brain) {
    const fallbacks = (brain.fallbacks ?? []).slice(0, MAX_FALLBACKS);
    const rapide = brain.rapide?.endpoint && brain.rapide?.model ? { endpoint: brain.rapide.endpoint, model: brain.rapide.model } : null;
    brain = { endpoint: brain.endpoint, model: brain.model, fallbacks, rapide };
    await StellaBrain.updateOne({ user: userId }, { $set: brain }, { upsert: true });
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
    // Agents métiers : leur propre modèle (selon leur niveau), avec la relève et la vraie fenêtre ;
    // le cerveau choisi pour Stella ne s'applique pas à eux.
    const business = typeof agent.id === 'string' && agent.id.startsWith('agent_metier_');
    if (!business && !stellaAgentIds(req.config).has(agent.id)) return agent;
    const chosen = business ? null : await deps.getBrain(req.user.id);
    // Routage par difficulté : une demande simple va au modèle rapide (s'il est disponible).
    const level = difficulty({ text: req.body?.text, files: req.body?.files });
    // Modèle rapide : celui de l'utilisateur, sinon celui de la plateforme (Qwen 4 via NVIDIA).
    const rapide = business ? null : (chosen?.rapide ?? platformFast());
    const fast = level === 'simple' && rapide && isUp(rapide) ? rapide : null;
    const brain = fast ?? pick(chainFor(chosen, { endpoint: agent.provider, model: agent.model }));
    if (!brain) return agent;
    // Surveillé : le modèle et ceux de sa relève, pour écarter à temps un modèle qui ne répond plus.
    for (const b of chainFor(chosen, { endpoint: agent.provider, model: agent.model }).slice(0, 3)) watch(b, req.user.id);
    if (fast) watch(fast, req.user.id);
    const sameProvider = brain.endpoint === agent.provider;
    const params = sameProvider ? { ...(agent.model_parameters ?? {}) } : {};
    if (!sameProvider && agent.model_parameters?.temperature != null) params.temperature = agent.model_parameters.temperature;
    // Réglages propres à certains fournisseurs (recherche web intégrée) : jamais envoyés aux autres.
    if (!NATIVE_PROVIDERS.has(brain.endpoint)) delete params.web_search;
    params.model = brain.model;
    // Fenêtre réelle du modèle (y compris quand le modèle vient de l'agent lui-même) : sans elle,
    // la plateforme suppose 32 000 jetons pour un modèle qu'elle ne connaît pas, et les instructions
    // + outils de Stella ne laissent plus de place au message.
    if (params.maxContextTokens == null && !NATIVE_PROVIDERS.has(brain.endpoint)) params.maxContextTokens = contextWindowOf(brain);
    logger.info(`[STELLA] cerveau : ${brain.endpoint} / ${brain.model} (demande ${level}, fenêtre ${params.maxContextTokens})`);
    return { ...agent, provider: brain.endpoint, model: brain.model, model_parameters: params, stellaBrain: brain, stellaLevel: level };
  } catch (error) {
    logger.warn(`[STELLA] cerveau non appliqué, modèle de l'agent conservé : ${error.message}`);
    return agent;
  }
}

/** Appelé quand une réponse de l'agent STELLA échoue : son modèle laisse la place au suivant. */
function reportBrainFailure(agent, error) {
  try {
    return agent?.stellaBrain ? markDown(agent.stellaBrain, error) : null;
  } catch {
    return null;
  }
}

module.exports = {
  getBrain,
  setBrain,
  applyBrain,
  brainOptions,
  stellaAgentIds,
  chainFor,
  probeModel,
  watch,
  platformFast,
  contextWindowOf,
  platformFallbacks,
  pick,
  healthOf,
  markDown,
  classifyFailure,
  reportBrainFailure,
  MAX_FALLBACKS,
};
