// Démo de la phase 1 : trois agents travaillent en même temps dans le vrai PC, chacun dans son
// propre document (jamais ceux de l'utilisateur), pendant que l'utilisateur garde sa souris.
// Chaque action passe par l'arbitre de stella-core (lancé par l'application de bureau).
//
//   node desktop/demo/constellation.js
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createCoreClient } = require('../../stella-core/clients/node/core-client');

const c = createCoreClient({ timeoutMs: 8000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-demo-'));
// Suffixe unique : chaque essai a ses propres documents et son propre navigateur.
const run = path.basename(work).replace('stella-demo-', '').toLowerCase();

async function waitWindow(predicate, ms = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const w = (await c.windows()).find(predicate);
    if (w) return w;
    await sleep(300);
  }
  return null;
}

function flatten(node, out = []) {
  out.push(node);
  for (const child of node.children || []) flatten(child, out);
  return out;
}

async function act(agent, window, app, target, op, args, intent) {
  const t = { app, window, ...target };
  const reply = await c.submit({ agent, screen: 'real', level: 'accessibility', target: t, op, args, intent, reversible: true, inverse: { op: 'set_value', target: t, args: { value: '' } } });
  const mark = reply.status === 'executed' ? '✓' : '✗';
  console.log(`${mark} ${agent.padEnd(6)} ${intent}${reply.reason ? ` — ${reply.reason}` : ''}`);
  return reply;
}

/** Saisie progressive par valeurs successives : visible, sans clavier ni souris. */
async function write(agent, window, app, target, text, intent, step = 4) {
  for (let i = step; i < text.length + step; i += step) {
    await act(agent, window, app, target, 'set_value', { value: text.slice(0, i) }, intent);
    await sleep(120);
  }
}

async function nova() {
  const file = path.join(work, `compte-rendu-nova-${run}.txt`);
  fs.writeFileSync(file, '');
  spawn('notepad.exe', [file], { detached: true, stdio: 'ignore' }).unref();
  const win = await waitWindow((w) => w.app === 'notepad.exe' && w.title.includes(`compte-rendu-nova-${run}`));
  if (!win) return console.log('✗ nova   Bloc-notes introuvable');
  await sleep(800);
  // Sécurité : n'écrire que dans notre propre document, vide (jamais dans un onglet de l'utilisateur).
  const editor = flatten(await c.tree(win.window, 8)).find((n) => n.role === 'document');
  if (!editor || (editor.value || '').trim() !== '') return console.log('✗ nova   le document affiché n’est pas celui de la démo : je n’écris pas');
  await write('nova', win.window, 'notepad.exe', { role: 'document' },
    'Compte rendu - réunion du 8 décembre\n- Ventes Douala : +12 %\n- Relancer le fournisseur de panneaux solaires\n- Préparer le devis Kribi', 'J’écris le compte rendu', 12);
}

async function lyra() {
  const chrome = String.raw`C:\Program Files\Google\Chrome\Application\chrome.exe`;
  if (!fs.existsSync(chrome)) return console.log('✗ lyra   Chrome introuvable');
  // Chrome de Stella : profil séparé et port de pilotage local (jamais le navigateur personnel).
  const port = 9300 + Math.floor(Math.random() * 600);
  const profile = path.join(work, 'chrome-profil');
  spawn(chrome, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check', '--new-window', `file:///${path.join(__dirname, 'formulaire.html').split(path.sep).join('/')}`], { detached: true, stdio: 'ignore' }).unref();
  const win = await waitWindow((w) => w.app === 'chrome.exe' && w.title.includes('Demande de devis'));
  if (!win) return console.log('✗ lyra   formulaire Chrome introuvable');
  await sleep(800);
  const page = (target, op, args, intent) =>
    c
      .submit({ agent: 'lyra', screen: 'real', level: 'api', target: { app: 'chrome.exe', path: 'formulaire.html', ...target }, op, args: { cdp_port: String(port), ...args }, intent, reversible: true, inverse: { op: 'noop', target: {}, args: {} } })
      .then((r) => (console.log(`${r.status === 'executed' ? '✓' : '✗'} lyra   ${intent}${r.reason ? ` — ${r.reason}` : ''}`), r));
  for (const [name, value, intent] of [
    ['Société', 'Hôtel Les Cocotiers', 'Je remplis la société'],
    ['Contact', 'Mme Ngo, 6 99 00 00 00', 'Je remplis le contact'],
    ['Besoin', 'Devis pour 40 panneaux solaires, livraison à Kribi', 'Je décris le besoin'],
  ]) {
    for (let i = 6; i < value.length + 6; i += 6) {
      await page({ role: 'edit', name }, 'set_value', { value: value.slice(0, i) }, intent);
      await sleep(120);
    }
  }
  await page({ role: 'button', name: 'Envoyer la demande' }, 'invoke', {}, 'J’envoie le formulaire de démonstration');
}

async function orion() {
  const excel = 'C:\\Program Files\\Microsoft Office\\Root\\Office16\\EXCEL.EXE';
  if (!fs.existsSync(excel)) return console.log('✗ orion  Excel introuvable');
  const book = path.join(work, `ventes-orion-${run}.csv`);
  // BOM UTF-8 et virgules : lu correctement par Excel quelle que soit la langue de Windows.
  fs.writeFileSync(book, '﻿Région,Ventes (FCFA)\nDouala,\nYaoundé,\nBafoussam,\n', 'utf8');
  spawn(excel, [book], { detached: true, stdio: 'ignore' }).unref();
  const win = await waitWindow((w) => w.app === 'excel.exe' && w.title.includes(`ventes-orion-${run}`), 60000);
  if (!win) return console.log('✗ orion  Excel introuvable');
  await sleep(2500);
  // Excel par COM (niveau API du cahier) : cellules écrites dans le classeur, sans l'affichage.
  for (const [cell, value, intent] of [
    ['B2', '18450000', 'Je remplis Douala'],
    ['B3', '14200000', 'Je remplis Yaoundé'],
    ['B4', '6730000', 'Je remplis Bafoussam'],
    ['A5', 'Total', 'J’ajoute la ligne Total'],
    ['B5', '=SUM(B2:B4)', 'Je calcule le total'],
  ]) {
    const reply = await c.submit({
      agent: 'orion', screen: 'real', level: 'api', target: { app: 'excel.exe', path: `ventes-orion-${run}`, name: cell },
      op: 'set_value', args: { value }, intent, reversible: true, inverse: { op: 'noop', target: {}, args: {} },
    });
    console.log(`${reply.status === 'executed' ? '✓' : '✗'} orion  ${intent}${reply.observed ? ` (${reply.observed})` : ''}${reply.reason ? ` — ${reply.reason}` : ''}`);
    await sleep(400);
  }
}

(async () => {
  const health = await c.health().catch(() => null);
  if (!health) {
    console.error('stella-core ne répond pas : lancez l’application de bureau STELLA.');
    process.exit(1);
  }
  console.log(`Démo Constellation — dossier de travail : ${work}\nBougez votre souris librement : Stella ne la touche pas. Ctrl+Alt+Échap ou souris secouée = arrêt d’urgence.\n`);
  const t0 = Date.now();
  await Promise.all([nova(), lyra(), orion()]);
  console.log(`\nTerminé en ${Math.round((Date.now() - t0) / 1000)} s. Les fenêtres de la démo restent ouvertes pour vérification.`);
  c.close();
})();
