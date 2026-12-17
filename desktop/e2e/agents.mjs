// STELLA — agents métiers dans la vraie interface : catalogue, espace d'un agent, tâche réelle
// confiée à un agent, et délégation automatique par Stella. Réponses chiffrées vérifiées.
//
//   STELLA_E2E_EMAIL=… STELLA_E2E_PASSWORD=… node desktop/e2e/agents.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '..', '..', '.runtime', 'mcp', 'package.json'));
const { chromium } = require('playwright');

const BASE = process.env.STELLA_E2E_URL || 'http://localhost:3080';
const { STELLA_E2E_EMAIL: EMAIL, STELLA_E2E_PASSWORD: PASSWORD } = process.env;
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-agents-'));
if (!EMAIL || !PASSWORD) {
  console.error('STELLA_E2E_EMAIL et STELLA_E2E_PASSWORD requis (compte de test local).');
  process.exit(2);
}

const results = [];
const step = async (name, fn) => {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true });
    console.log(`✔ ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`✘ ${name} — ${error.message.split('\n')[0]}`);
  }
};

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'fr-FR' })).newPage();
const shot = (name) => page.screenshot({ path: path.join(OUT, `${name}.png`) });

/** Attend une réponse qui contient tous les motifs ; échoue sur une erreur affichée. */
async function waitReply(patterns, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let text = '';
  while (Date.now() < deadline) {
    text = await page.evaluate(() => document.querySelector('main')?.innerText ?? document.body.innerText);
    if (patterns.every((p) => p.test(text))) return text;
    const error = /n'a pas pu mener|n’a pas pu mener|erreur est survenue|fenêtre de contexte/i.exec(text);
    if (error) throw new Error(`erreur affichée : ${text.slice(Math.max(0, error.index - 60), error.index + 160).replace(/\s+/g, ' ')}`);
    await page.waitForTimeout(1000);
  }
  throw new Error(`réponse attendue absente ; fin de page : ${text.slice(-400).replace(/\s+/g, ' ')}`);
}

await step('connexion', async () => {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.locator('input[type="password"]').waitFor({ timeout: 30_000 });
  await page.waitForTimeout(800);
  // Le formulaire peut se remonter après le premier rendu : on réessaie tant qu'on est sur /login.
  for (let attempt = 0; attempt < 3 && page.url().includes('/login'); attempt++) {
    await page.fill('input[type="email"], input[name="email"]', EMAIL);
    await page.fill('input[type="password"]', PASSWORD);
    await page.click('button[type="submit"]');
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15_000 }).catch(() => undefined);
  }
  if (page.url().includes('/login')) throw new Error('connexion impossible');
  await page.getByRole('textbox').first().waitFor({ timeout: 30_000 });
  // Un rechargement garde la session (cookie de rafraîchissement).
  await page.reload();
  await page.waitForTimeout(2000);
  if (page.url().includes('/login')) throw new Error('session perdue au rechargement');
});

await step('catalogue : tous les agents, recherche', async () => {
  await page.goto(`${BASE}/agents-metiers`);
  await page.locator('.sta-card').first().waitFor({ timeout: 20_000 });
  const total = await page.locator('.sta-card').count();
  await shot('1-catalogue');
  await page.fill('.sta-search input', 'douane');
  const found = await page.locator('.sta-card').allInnerTexts();
  if (!found.some((t) => /Douane et transit/.test(t))) throw new Error('recherche « douane » sans résultat');
  if (total < 50) throw new Error(`${total} agents affichés`);
  return `${total} agents ; « douane » → ${found.length} résultat(s)`;
});

await step('espace du Comptable', async () => {
  await page.goto(`${BASE}/agents-metiers/comptable`);
  await page.getByRole('heading', { name: 'Comptable SYSCOHADA' }).waitFor({ timeout: 20_000 });
  await shot('2-espace-comptable');
  const chips = await page.locator('.sta-chips button').count();
  const sections = await page.locator('.sta-sections button').count();
  return `${chips} tâches fréquentes, ${sections} sections, logiciels : ${(await page.locator('.sta-tools').innerText()).replace(/\s+/g, ' ')}`;
});

await step('tâche confiée au Comptable : écritures d’une facture d’achat', async () => {
  await page.locator('.sta-chips button').first().click();
  await page.waitForURL(/\/c\//, { timeout: 30_000 });
  // TVA 2 500 000 × 19,25 % = 481 250 ; TTC = 2 981 250.
  await waitReply([/481[\s  .]?250/, /2[\s  .]?981[\s  .]?250/], 240_000);
  await shot('3-reponse-comptable');
  return 'TVA 481 250 et TTC 2 981 250 justes';
});

await step('Stella délègue une question fiscale', async () => {
  await page.goto(`${BASE}/c/new`);
  const box = page.getByRole('textbox').first();
  await box.waitFor({ timeout: 30_000 });
  await box.fill('Calcule la TVA à reverser ce mois : ventes 45 000 000 FCFA HT, achats 28 000 000 FCFA HT, TVA 19,25 %.');
  await box.press('Enter');
  // (45 000 000 − 28 000 000) × 19,25 % = 3 272 500.
  await waitReply([/3[\s  .]?272[\s  .]?500/], 240_000);
  await shot('4-delegation');
  return 'TVA à reverser 3 272 500 FCFA juste';
});

await browser.close();
console.log(`\nCaptures : ${OUT}`);
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `${failed} étape(s) en échec` : 'Parcours des agents réussi');
process.exit(failed ? 1 : 0);
