// STELLA — parcours de bout en bout dans la vraie interface, comme un utilisateur :
// connexion, en-tête (Cerveau, Parler à Stella), question écrite, puis question à la voix
// (micro simulé avec un enregistrement), réponse lue à voix haute. Captures à chaque étape.
//
//   STELLA_E2E_EMAIL=… STELLA_E2E_PASSWORD=… node desktop/e2e/parcours.mjs [--voix fichier.wav]
//
// Compte de test local uniquement (jamais celui de l'utilisateur).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '..', '..', '.runtime', 'mcp', 'package.json'));
const { chromium } = require('playwright');

const BASE = process.env.STELLA_E2E_URL || 'http://localhost:3080';
const EMAIL = process.env.STELLA_E2E_EMAIL;
const PASSWORD = process.env.STELLA_E2E_PASSWORD;
const voiceArg = process.argv.indexOf('--voix');
const VOICE_WAV = voiceArg > 0 ? path.resolve(process.argv[voiceArg + 1]) : null;
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-parcours-'));
if (!EMAIL || !PASSWORD) {
  console.error('STELLA_E2E_EMAIL et STELLA_E2E_PASSWORD requis (compte de test local).');
  process.exit(2);
}

const results = [];
const step = async (name, fn) => {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, ms: Date.now() - t0, detail });
    console.log(`✔ ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - t0, detail: error.message });
    console.log(`✘ ${name} — ${error.message.split('\n')[0]}`);
  }
};

const args = ['--use-fake-ui-for-media-stream'];
if (VOICE_WAV) args.push('--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${VOICE_WAV}%noloop`);
const browser = await chromium.launch({ channel: 'msedge', headless: true, args });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'fr-FR', permissions: ['microphone'] });
const page = await context.newPage();
const consoleErrors = [];
let crashed = false;
page.on('crash', () => (crashed = true));
page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text().slice(0, 200)));
const shot = (name) => page.screenshot({ path: path.join(OUT, `${name}.png`) });

/** Attend qu'un texte apparaisse dans la dernière réponse de Stella. */
async function waitReply(pattern, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    last = await page.evaluate(() => document.querySelector('main')?.innerText ?? document.body.innerText);
    if (pattern.test(last)) return last;
    const error = /n'a pas pu mener|n’a pas pu mener|Something went wrong|erreur est survenue|fenêtre de contexte/i.exec(last);
    if (error) throw new Error(`erreur affichée : ${last.slice(Math.max(0, error.index - 80), error.index + 200).replace(/\s+/g, ' ')}`);
    await page.waitForTimeout(1000);
  }
  throw new Error(`réponse attendue absente après ${timeoutMs / 1000} s ; fin de page : ${last.slice(-300).replace(/\s+/g, ' ')}`);
}

await step('connexion', async () => {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('input[name="email"], input[type="email"]', EMAIL);
  await page.fill('input[name="password"], input[type="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 30_000 });
  await page.getByRole('textbox').first().waitFor({ timeout: 30_000 });
  await shot('1-accueil');
  return page.url();
});

await step('en-tête : Cerveau et Parler à Stella visibles', async () => {
  const brain = page.locator('.stb-brain');
  const voice = page.getByRole('button', { name: /Parler à Stella/i });
  await brain.waitFor({ timeout: 15_000 });
  await voice.waitFor({ timeout: 15_000 });
  return `cerveau affiché : « ${(await brain.innerText()).replace(/\s+/g, ' ').trim()} »`;
});

await step('question écrite : 17 × 23', async () => {
  const box = page.getByRole('textbox').first();
  await box.fill('Combien font 17 fois 23 ? Réponds juste par le nombre.');
  await box.press('Enter');
  const text = await waitReply(/\b391\b/, 180_000);
  await shot('2-reponse-ecrite');
  return 'réponse contenant 391';
});

if (VOICE_WAV) {
  await step('question à la voix : 12 × 12, réponse lue à voix haute', async () => {
    // Mode d'écoute : « pc » (Whisper, micro simulé fiable) ou « navigateur » (service du navigateur).
    await page.evaluate((mode) => localStorage.setItem('stella-ecoute', mode), process.env.STELLA_E2E_ECOUTE || 'pc');
    await page.goto(`${BASE}/c/new`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('textbox').first().waitFor({ timeout: 30_000 });
    const tts = page.waitForResponse((r) => r.url().includes('/speech/tts') && r.request().method() === 'POST', { timeout: 240_000 });
    const stt = page.waitForResponse((r) => r.url().includes('/speech/stt') && r.request().method() === 'POST', { timeout: 60_000 });
    tts.catch(() => undefined);
    stt.catch(() => undefined);
    const clicked = Date.now();
    await page.getByRole('button', { name: /Parler à Stella/i }).click();
    await page.locator('.stv-panel').waitFor({ timeout: 10_000 });
    await shot('3-orbe-ecoute');
    let heard;
    let heardAt;
    if ((process.env.STELLA_E2E_ECOUTE || 'pc') === 'navigateur') {
      // Écoute du navigateur : la phrase apparaît dans l'orbe pendant qu'on parle.
      await page.waitForFunction(() => document.querySelector('.stv-heard')?.textContent?.length > 3, null, { timeout: 60_000 });
      heard = (await page.locator('.stv-heard').innerText()).replace(/[«»]/g, '').trim();
      heardAt = Date.now();
    } else {
      const sttResponse = await stt;
      heardAt = Date.now();
      heard = (await sttResponse.json().catch(() => ({}))).text;
      if (!heard) throw new Error(`transcription vide (statut ${sttResponse.status()})`);
    }
    await waitReply(/\b144\b/, 180_000);
    const ttsResponse = await tts;
    const firstVoiceAt = (await ttsResponse.finished().then(() => Date.now()));
    if (ttsResponse.status() !== 200) throw new Error(`voix de Stella : statut ${ttsResponse.status()}`);
    const timing = `transcription ${((heardAt - clicked) / 1000).toFixed(1)} s après le clic, première phrase parlée ${((firstVoiceAt - heardAt) / 1000).toFixed(1)} s après`;
    await shot('4-reponse-vocale');
    return `entendu « ${heard} », réponse 144 ; ${timing}`;
  });
}

await browser.close();
console.log(`\nCaptures : ${OUT}`);
if (consoleErrors.length) console.log(`Erreurs de la console du navigateur (${consoleErrors.length}) : ${consoleErrors.slice(0, 3).join(' | ')}`);
if (crashed) console.log('LA PAGE A PLANTÉ pendant le parcours');
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `${failed} étape(s) en échec` : 'Parcours complet réussi');
process.exit(failed ? 1 : 0);
