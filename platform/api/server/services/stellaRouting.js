/**
 * STELLA — routage par difficulté : chaque demande va au modèle qui la sert le mieux.
 *  - « simple » (salutation, question courte, ordre direct : « ouvre Excel ») → modèle rapide ;
 *  - « standard » → modèle principal ;
 *  - « complexe » (analyse, plan, code, calcul, document joint, longue consigne) → modèle principal,
 *    jamais le rapide.
 * Estimation locale, instantanée (aucun appel de modèle) : en cas de doute, la demande n'est pas
 * « simple » — le modèle principal ne se trompe pas de niveau, il coûte seulement plus.
 */

const COMPLEX = [
  /analys|strat[ée]g|plan(ifi|\b)|rapport|bilan|audit|compar|optimis|architectur|diagnost|pr[ée]vision|budget|tr[ée]sorerie/i,
  /\bcode\b|programm|script|fonction|bug|d[ée]bogu|sql|api\b|d[ée]ploi|algorithm/i,
  /calcul|formule|statisti|tableau crois|pourcentage|rentabilit|amortiss|marge/i,
  /juridi|contrat|clause|ohada|fiscal|conformit|r[èe]glement/i,
  /mission|[ée]tapes?|automatis|pour chaque|tous les|chaque (fichier|client|ligne)|en masse/i,
  /pourquoi|explique|d[ée]montr|r[ée]dige|synth[èe]s|traduis|r[ée]sume|propose/i,
];

const SIMPLE = [
  /^(bonjour|bonsoir|salut|coucou|hello|hi|merci|ok|d'accord|super|parfait|top)\b/i,
  /^(ouvre|lance|ferme|affiche|montre|cherche|trouve|mets|baisse|monte|arr[êe]te|reprends|envoie[- ]moi)\b/i,
  /^(quelle? |qui |o[ùu] |quand |combien )/i,
];

/**
 * Difficulté d'une demande.
 * @param {{ text?: string, files?: unknown[] }} request
 * @returns {'simple' | 'standard' | 'complexe'}
 */
function difficulty({ text = '', files = [] } = {}) {
  const t = String(text ?? '').trim();
  if ((Array.isArray(files) && files.length) || t.length > 600 || t.split('\n').length > 6) return 'complexe';
  if (COMPLEX.some((pattern) => pattern.test(t))) return 'complexe';
  const questions = (t.match(/\?/g) ?? []).length;
  if (t.length <= 140 && questions <= 1 && (SIMPLE.some((pattern) => pattern.test(t)) || t.split(/\s+/).length <= 6)) {
    return 'simple';
  }
  return 'standard';
}

module.exports = { difficulty };
