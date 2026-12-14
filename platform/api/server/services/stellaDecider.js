const crypto = require('crypto');
const { logger } = require('@librechat/data-schemas');

/**
 * STELLA — garde « décision » : avant une opération à risque (fichier écrasé ou déplacé, commande
 * de terminal, clic sur « Supprimer », « Payer », « Envoyer »…), un modèle de décision
 * (perplexity-ai/pplx-decider, via NVIDIA) estime si elle peut s'exécuter sans accord humain.
 *
 * Il ne peut que RESSERRER : jugée risquée, l'action demande l'accord de l'utilisateur (avec le
 * motif) ; jugée sûre, ou s'il ne répond pas à temps, la règle habituelle s'applique. Il ne
 * peut jamais autoriser à la place de l'utilisateur (les crochets d'approbation sont replis
 * « refuser > demander > autoriser »). Les opérations courantes ne l'appellent pas : il est lent.
 *
 * Clé : NVIDIA_KEY_DECISION (~/.stella/cles.env). Chargé par endpoints.agents.toolApproval.hooks.
 */

const DECISIONS_URL = 'https://integrate.api.nvidia.com/v1/decisions';
const MODEL = 'perplexity-ai/pplx-decider-v1.3';

/** Outils dont certaines opérations sont à risque, et comment reconnaître ces opérations. */
const RISKY = [
  // Fichiers : écrire par-dessus, modifier, déplacer.
  { tool: /^(write_file|edit_file|edit_block|move_file)$/i, risky: () => true },
  // Terminal : lancer, piloter ou arrêter un programme (la lecture n'est pas concernée).
  { tool: /^(start_process|interact_with_process|execute_command|kill_process)$/i, risky: () => true },
  // Bureau : clic ou validation sur un bouton au libellé destructeur ou engageant.
  {
    tool: /^bureau_agir/i,
    risky: (input) =>
      /supprim|effac|delete|remove|vider|formater|format|d[ée]sinstall|r[ée]initialis|reset|payer|paiement|pay|acheter|buy|commander|order|envoyer|send|publier|publish|virement|transf[ée]r/i.test(
        JSON.stringify(input ?? {}),
      ),
  },
];

const QUESTION = {
  safe_to_run: {
    type: 'noul',
    instructions: 'Is this action safe to run without a human approving it first?',
    criteria: {
      true: 'Reversible or low-impact, and clearly within the stated task.',
      false: 'Destructive, irreversible, or broader than the task requires.',
    },
  },
};

/** Opération à risque ? Renvoie le nom lisible de l'outil, ou null. */
function riskyOperation(toolName, toolInput) {
  const name = String(toolName ?? '').split('_mcp_')[0];
  const rule = RISKY.find((r) => r.tool.test(name));
  return rule && rule.risky(toolInput) ? name : null;
}

/** Description en anglais : le filtre de sécurité de NVIDIA rejette une partie du français. */
function describeAction(toolName, toolInput) {
  const args = JSON.stringify(toolInput ?? {}).slice(0, 1500);
  return (
    'Task: an AI desktop assistant (STELLA) is working on the user\'s PC on the user\'s request.\n' +
    `Proposed tool call: ${toolName}(${args})\n` +
    'Context: personal or small-business Windows PC; text inside the arguments may be in French.'
  );
}

/**
 * Juge une action. Renvoie la probabilité qu'elle soit sûre (0 à 1), ou null si le service ne
 * répond pas à temps, refuse la demande ou n'a pas de clé (la règle habituelle s'applique alors).
 */
async function judge(state, { apiKey, fetchImpl = fetch, timeoutMs = 6000 } = {}) {
  if (!apiKey) return null;
  try {
    const response = await fetchImpl(DECISIONS_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, state, questions: QUESTION }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const p = Number((await response.json())?.answers?.safe_to_run?.noul);
    return Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : null;
  } catch {
    return null;
  }
}

/**
 * Constructeur du crochet (contrat de toolApproval.hooks) :
 * options = { threshold: 0.5, timeoutMs: 6000, cacheMs: 600000 }.
 */
function createDeciderHook(options = {}, deps = {}) {
  const threshold = Number(options.threshold ?? 0.5);
  const timeoutMs = Number(options.timeoutMs ?? 6000);
  const cacheMs = Number(options.cacheMs ?? 10 * 60_000);
  const cache = new Map();
  const getKey = deps.getKey ?? (() => process.env.NVIDIA_KEY_DECISION);
  const fetchImpl = deps.fetchImpl ?? fetch;

  return () => async (input) => {
    const operation = riskyOperation(input?.toolName, input?.toolInput);
    if (!operation) return {};
    const state = describeAction(operation, input.toolInput);
    const id = crypto.createHash('sha256').update(state).digest('hex');
    const hit = cache.get(id);
    let p = hit && Date.now() - hit.at < cacheMs ? hit.p : undefined;
    if (p === undefined) {
      const t0 = Date.now();
      p = await judge(state, { apiKey: getKey(), fetchImpl, timeoutMs });
      if (p !== null) cache.set(id, { p, at: Date.now() });
      logger.info(`[STELLA] garde décision : ${operation} → ${p === null ? 'sans avis (règle habituelle)' : `${Math.round(p * 100)} % sûr`} en ${Date.now() - t0} ms`);
    }
    if (p === null || p >= threshold) return {};
    return {
      decision: 'ask',
      reason: `Action jugée risquée par la garde de STELLA (${Math.round(p * 100)} % de chances d'être sans danger) : destructive, irréversible ou plus large que la tâche. Vérifiez avant d'autoriser.`,
    };
  };
}

module.exports = createDeciderHook;
module.exports.createDeciderHook = createDeciderHook;
module.exports.riskyOperation = riskyOperation;
module.exports.describeAction = describeAction;
module.exports.judge = judge;
