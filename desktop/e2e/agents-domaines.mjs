// STELLA — une vraie tâche par domaine, dans la vraie interface, réponse chiffrée vérifiée.
// Chaque tâche est confiée à l'agent métier concerné (ou à Stella, qui délègue au bon pôle).
//
//   STELLA_E2E_EMAIL=… STELLA_E2E_PASSWORD=… node desktop/e2e/agents-domaines.mjs [slug…]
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
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-domaines-'));
const N = String.raw`[\s  .]?`;
const num = (s) => new RegExp(s.replace(/ /g, N));

/** Tâches à réponse vérifiable (aucun nombre attendu ne figure dans la question). */
const TASKS = [
  { agent: 'strategie', q: "Un investissement de 50 000 000 FCFA rapporte 12 500 000 FCFA de flux net par an. Quel est son délai de récupération simple ?", a: [/\b4\s*ans/i] },
  { agent: 'tresorier', q: 'Trésorerie au 1er janvier : 5 000 000 FCFA. Chaque mois : encaissements 3 200 000, salaires 1 800 000, loyer 600 000, fournisseurs 1 100 000. En mars, un équipement de 2 500 000 est payé comptant. Quelle est la trésorerie fin mars ?', a: [num('1 600 000')] },
  { agent: 'juriste', q: "Quelle est la durée maximale d'une société commerciale selon l'Acte uniforme OHADA relatif aux sociétés commerciales ?", a: [/99\s*ans/i] },
  { agent: 'rh-paie', q: 'Un salarié a un salaire brut de 500 000 FCFA et des retenues salariales totales de 63 500 FCFA. Quel est son net à payer ?', a: [num('436 500')] },
  { agent: 'commercial', q: 'Fais le devis de 200 sacs de ciment à 5 200 FCFA HT avec une remise de 5 %, TVA 19,25 %. Donne le total HT après remise et le total TTC.', a: [num('988 000'), num('1 178 190')] },
  { agent: 'achats-stocks', q: 'Un article se vend 40 unités par jour, le fournisseur livre en 6 jours et le stock de sécurité est de 2 jours de vente. À quel niveau de stock faut-il commander ?', a: [/\b320\b/] },
  { agent: 'data-bi', q: 'Le chiffre d’affaires passe de 120 millions à 150 millions de FCFA. Quel est le taux de croissance ?', a: [/\b25\s*%/] },
  { agent: 'btp', q: 'Combien de sacs de ciment de 50 kg faut-il pour 25 m³ de béton dosé à 350 kg/m³ ?', a: [/\b175\b/] },
  { agent: 'microfinance', q: 'Calcule la mensualité constante d’un prêt de 5 000 000 FCFA à 18 % par an sur 24 mois.', a: [/249[\s  .]?6[12]\d/] },
  { agent: 'ecole', q: "Un élève a 12 en mathématiques (coefficient 2), 15 en français (coefficient 3) et 9 en anglais (coefficient 1). Quelle est sa moyenne ?", a: [/\b13\b/] },
  { agent: 'immobilier', q: "Un appartement acheté 30 000 000 FCFA est loué 250 000 FCFA par mois. Quelle est sa rentabilité locative brute annuelle ?", a: [/\b10\s*%/] },
  // Dictée mal transcrite (« douce » pour « douze ») : Stella doit comprendre le sens plausible.
  { agent: null, q: 'Combien font douce fois douze ?', a: [/\b144\b/] },
  { agent: null, q: "Calcule le délai de récupération d'un investissement de 80 000 000 FCFA qui dégage 20 000 000 FCFA de flux net par an.", a: [/\b4\s*ans/i] },
];

if (!EMAIL || !PASSWORD) {
  console.error('STELLA_E2E_EMAIL et STELLA_E2E_PASSWORD requis (compte de test local).');
  process.exit(2);
}
const only = process.argv.slice(2);
const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'fr-FR' })).newPage();

await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
await page.locator('input[type="password"]').waitFor({ timeout: 30_000 });
await page.waitForTimeout(800);
for (let i = 0; i < 3 && page.url().includes('/login'); i++) {
  await page.fill('input[type="email"], input[name="email"]', EMAIL);
  await page.fill('input[type="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15_000 }).catch(() => undefined);
}

/** Texte de la dernière réponse (pas la question, qui contient d'autres nombres). */
const lastReply = () =>
  page.evaluate(() => {
    const main = document.querySelector('main')?.innerText ?? '';
    return main;
  });

const rows = [];
for (const task of TASKS.filter((t) => !only.length || only.includes(t.agent ?? 'stella'))) {
  const label = task.agent ?? 'stella (délégation)';
  const t0 = Date.now();
  let ok = false;
  let detail = '';
  try {
    const params = new URLSearchParams({ prompt: task.q, submit: 'true' });
    if (task.agent) {
      params.set('endpoint', 'agents');
      params.set('agent_id', `agent_metier_${task.agent}`);
    }
    await page.goto(`${BASE}/c/new?${params}`, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(/\/c\/(?!new)/, { timeout: 60_000 });
    const deadline = Date.now() + 240_000;
    while (Date.now() < deadline) {
      const text = await lastReply();
      const answer = text.slice(text.indexOf(task.q.slice(-25)) + 25);
      if (task.a.every((re) => re.test(answer))) {
        ok = true;
        break;
      }
      const error = /n'a pas pu mener|n’a pas pu mener|erreur est survenue|fenêtre de contexte/i.exec(answer);
      if (error) {
        detail = answer.slice(error.index - 40, error.index + 200).replace(/\s+/g, ' ');
        break;
      }
      const busy = await page.locator('button[aria-label*="Arrêter"], button[aria-label*="Stop"]').count();
      if (!busy && Date.now() - t0 > 20_000) {
        // Réponse terminée sans la valeur attendue : on note un extrait.
        await page.waitForTimeout(1500);
        const final = (await lastReply()).slice(-500).replace(/\s+/g, ' ');
        if (task.a.every((re) => re.test(final))) ok = true;
        else detail = `réponse sans la valeur attendue : …${final.slice(-260)}`;
        break;
      }
      await page.waitForTimeout(1000);
    }
    if (!ok && !detail) detail = 'pas de réponse en 240 s';
  } catch (error) {
    detail = error.message.split('\n')[0];
  }
  const ms = Date.now() - t0;
  rows.push({ label, ok, ms, detail });
  if (!ok) await page.screenshot({ path: path.join(OUT, `${label.replace(/\W+/g, '-')}.png`) });
  console.log(`${ok ? '✔' : '✘'} ${label.padEnd(22)} ${(ms / 1000).toFixed(1).padStart(6)} s ${detail}`);
}
await browser.close();
const passed = rows.filter((r) => r.ok).length;
console.log(`\n${passed}/${rows.length} tâches justes. Captures des échecs : ${OUT}`);
process.exit(passed === rows.length ? 0 : 1);
