// STELLA — réflexes : une tâche de bureau déjà réussie est rejouée sans appeler le modèle.
//
// Mémoriser : la suite d'actions qui vient de réussir est enregistrée avec ses paramètres
// (« Dupont » devient {{client}}), dans la mémoire d'interface de stella-core, partagée par tous
// les agents. Rejouer : chaque étape repasse par l'arbitre (journal, accords, priorité à l'humain),
// à vitesse machine ; à la première étape qui ne se passe pas comme prévu, le réflexe s'arrête et
// rend la main au modèle, qui reprend à partir de là.

/** Champs d'une étape qui peuvent contenir un paramètre. */
const PARAM_FIELDS = ['valeur', 'nom', 'url', 'classeur', 'attendu', 'intention'];
/** Champs conservés d'une étape (rien d'autre n'est mémorisé : ni fenêtre, ni coordonnées d'écran). */
const STEP_FIELDS = ['operation', 'niveau', 'role', 'nom', 'classeur', 'valeur', 'url', 'attendu', 'intention', 'effet_externe', 'irreversible'];
/** Opérations jamais mémorisées : lecture (sans effet) et clics par coordonnées (fragiles). */
const SKIPPED = new Set(['read']);

export class ReflexError extends Error {}

const PARAM_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Étapes réutilisables à partir des actions réussies : seuls les champs utiles sont gardés, et
 * chaque valeur de paramètre est remplacée par {{nom}} (les plus longues d'abord).
 */
export function templateSteps(actions, params = {}) {
  for (const name of Object.keys(params)) {
    if (!PARAM_NAME.test(name)) throw new ReflexError(`Nom de paramètre invalide : « ${name} » (minuscules, chiffres, _)`);
  }
  const values = Object.entries(params)
    .filter(([, v]) => typeof v === 'string' && v.length >= 2)
    .sort((a, b) => b[1].length - a[1].length);
  const steps = [];
  for (const action of actions) {
    if (SKIPPED.has(action.operation) || (action.x != null && !action.nom && !action.role)) continue;
    const step = {};
    for (const field of STEP_FIELDS) if (action[field] != null && action[field] !== '') step[field] = action[field];
    for (const field of PARAM_FIELDS) {
      if (typeof step[field] !== 'string') continue;
      for (const [name, value] of values) step[field] = step[field].replace(new RegExp(escape(value), 'g'), `{{${name}}}`);
    }
    steps.push(step);
  }
  if (!steps.length) throw new ReflexError('Aucune action réussie à mémoriser pour cette application.');
  return steps;
}

/** Paramètres attendus par un réflexe. */
export function paramsOf(steps) {
  const names = new Set();
  for (const step of steps) {
    for (const field of PARAM_FIELDS) {
      for (const m of String(step[field] ?? '').matchAll(/\{\{([a-z][a-z0-9_]*)\}\}/g)) names.add(m[1]);
    }
  }
  return [...names];
}

/** Étapes concrètes : {{nom}} remplacé par la valeur fournie ; un paramètre manquant est refusé. */
export function instantiate(steps, params = {}) {
  const missing = paramsOf(steps).filter((name) => typeof params[name] !== 'string');
  if (missing.length) throw new ReflexError(`Paramètres manquants : ${missing.join(', ')}`);
  return steps.map((step) => {
    const out = { ...step };
    for (const field of PARAM_FIELDS) {
      if (typeof out[field] === 'string') out[field] = out[field].replace(/\{\{([a-z][a-z0-9_]*)\}\}/g, (_, name) => params[name]);
    }
    return out;
  });
}

/**
 * Rejoue les étapes une à une. `submitStep(step)` doit renvoyer le résultat de bureau_agir
 * ({ decision, statut, motif }). S'arrête à la première étape non exécutée.
 */
export async function runReflex(steps, { submitStep, now = () => Date.now() }) {
  const started = now();
  for (let i = 0; i < steps.length; i++) {
    const result = await submitStep(steps[i], i);
    const ok = result?.statut === 'executed' || (result?.decision === 'allow' && result?.statut === 'approved');
    if (!ok) {
      return {
        termine: false,
        etapes_faites: i,
        etapes: steps.length,
        arret: { etape: i + 1, action: steps[i].intention ?? steps[i].operation, decision: result?.decision, statut: result?.statut, motif: result?.motif },
        duree_ms: now() - started,
      };
    }
  }
  return { termine: true, etapes_faites: steps.length, etapes: steps.length, duree_ms: now() - started };
}

/** Clé de la mémoire de stella-core pour les réflexes d'une application. */
export const reflexApp = (application) => `reflexe:${String(application).toLowerCase()}`;
