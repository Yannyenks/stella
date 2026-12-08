// Tarifs fournisseurs et calcul du prix de vente.
// Unité : micro-dollars entiers (1 $ = 1 000 000 µ$) pour n'avoir aucune erreur d'arrondi.
// Source des tarifs Anthropic : grille publique relevée le 2026-10-06. À revérifier avant mise en production.
// Un modèle absent de cette table est REFUSÉ : on ne sert jamais un modèle dont on ne connaît pas le coût.

export const MARKUP = 4; // prix de vente = coût fournisseur × 4 (300 % de marge brute)

/** $ par million de jetons. cacheWrite = écriture de cache (×1,25 de l'entrée), cacheRead = lecture. */
const ANTHROPIC = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, longContext: { above: 100_000, input: 0.5, output: 2.5 } },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25 },
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1 },
};

const CACHE_WRITE_FACTOR = 1.25;

export class PricingError extends Error {}

export function priceOf(model) {
  const price = ANTHROPIC[model];
  if (!price) throw new PricingError(`Modèle non tarifé : ${model}`);
  return price;
}

export function isPriced(model) {
  return Object.hasOwn(ANTHROPIC, model);
}

/** $/MTok × jetons → micro-dollars, arrondi au supérieur (jamais en défaveur d'Axe Holding). */
function micro(dollarsPerMTok, tokens) {
  return Math.ceil(dollarsPerMTok * tokens);
}

/**
 * Coût fournisseur réel d'un appel, en micro-dollars, à partir de l'objet `usage` renvoyé par l'API.
 */
export function providerCost(model, usage) {
  const p = priceOf(model);
  const input = usage.input_tokens ?? 0;
  const cacheCreate = usage.cache_creation_input_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  const promptSize = input + cacheCreate + cacheRead;
  const rate = p.longContext && promptSize > p.longContext.above ? { ...p, ...p.longContext } : p;
  return (
    micro(rate.input, input) +
    micro(rate.input * CACHE_WRITE_FACTOR, cacheCreate) +
    micro(p.cacheRead, cacheRead) +
    micro(rate.output, output)
  );
}

/** Prix de vente (débité au client) = coût × MARKUP. */
export function salePrice(costMicro, markup = MARKUP) {
  return costMicro * markup;
}

/**
 * Montant maximal à réserver avant l'appel : estimation haute de l'entrée (≈ 1 jeton pour 3 octets
 * de requête) + la totalité de max_tokens en sortie, au tarif le plus élevé applicable, × MARKUP.
 */
export function reservationFor(model, requestBytes, maxTokens, markup = MARKUP) {
  const p = priceOf(model);
  const estInput = Math.ceil(requestBytes / 3);
  const rate = p.longContext ? { ...p, ...p.longContext } : p;
  return (micro(rate.input * CACHE_WRITE_FACTOR, estInput) + micro(rate.output, maxTokens)) * markup;
}

export const toDollars = (microAmount) => Number(microAmount) / 1_000_000;
