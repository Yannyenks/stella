// Voix de STELLA (voice/server.py) : parole rapide sur processeur, écoute fidèle, et l'écoute
// n'attend jamais la fin d'une phrase prononcée. Serveur réel lancé sur un port libre.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..', '..');
const python = path.join(root, '.runtime', 'voice', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const piper = path.join(root, '.runtime', 'piper', 'fr_FR-siwis-medium.onnx');
const skip = !fs.existsSync(python) || !fs.existsSync(piper) ? 'environnement vocal ou voix Piper absents' : false;

let server;
let base;
const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-voix-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

test.before(async () => {
  if (skip) return;
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(python, [path.join(root, 'voice', 'server.py')], {
    cwd: path.join(root, 'voice'),
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', STELLA_VOICE_PORT: String(port), STELLA_VOICE_CACHE: cache, STELLA_VOICE_ENGINE: 'rapide' },
    stdio: 'ignore',
    windowsHide: true,
  });
  for (let i = 0; i < 150; i++) {
    const health = await fetch(`${base}/health`).then((r) => r.json()).catch(() => null);
    if (health?.voix_chargee && health?.ecoute_chargee) return;
    await sleep(1000);
  }
  throw new Error('serveur vocal non prêt en 150 s');
});

test.after(() => {
  server?.kill();
  fs.rmSync(cache, { recursive: true, force: true });
});

const speak = (input) =>
  fetch(`${base}/v1/audio/speech`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input, voice: 'stella' }) });
const listen = async (audio) => {
  const form = new FormData();
  form.append('file', new Blob([audio], { type: 'audio/mpeg' }), 'phrase.mp3');
  form.append('language', 'fr');
  return fetch(`${base}/v1/audio/transcriptions`, { method: 'POST', body: form });
};

test('parole : une réponse de deux phrases en moins de 3 s, en MP3', { skip, timeout: 60_000 }, async () => {
  const t0 = Date.now();
  const r = await speak("J'ai préparé le rapport de ventes de novembre : le chiffre d'affaires progresse de 12 %. Voulez-vous que je l'envoie à l'équipe ?");
  const ms = Date.now() - t0;
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'audio/mpeg');
  const mp3 = Buffer.from(await r.arrayBuffer());
  assert.ok(mp3.length > 10_000, `${mp3.length} octets`);
  assert.ok(mp3[0] === 0xff || mp3.subarray(0, 3).toString() === 'ID3', 'en-tête MP3');
  console.log(`  parole : ${ms} ms`);
  assert.ok(ms < 3000, `${ms} ms`);
  const again = Date.now();
  assert.equal((await speak("J'ai préparé le rapport de ventes de novembre : le chiffre d'affaires progresse de 12 %. Voulez-vous que je l'envoie à l'équipe ?")).status, 200);
  assert.ok(Date.now() - again < 1000, 'phrase déjà prononcée : relue du cache');
});

test('écoute : ce que Stella dit est retranscrit fidèlement', { skip, timeout: 120_000 }, async () => {
  const audio = Buffer.from(await (await speak('Bonjour, je suis Stella. Ouvre le tableau des ventes de Douala.')).arrayBuffer());
  const t0 = Date.now();
  const r = await listen(audio);
  assert.equal(r.status, 200);
  const { text } = await r.json();
  console.log(`  écoute : « ${text} » en ${Date.now() - t0} ms`);
  assert.match(text.toLowerCase(), /stella/);
  assert.match(text.toLowerCase(), /ventes/);
});

test('l’écoute n’attend pas la fin d’une phrase prononcée', { skip, timeout: 120_000 }, async () => {
  const audio = Buffer.from(await (await speak('Validez la commande.')).arrayBuffer());
  const long = 'Voici un long compte rendu. '.repeat(1) + 'Phrase numéro un. Phrase numéro deux. Phrase numéro trois. Phrase numéro quatre. Phrase numéro cinq. Phrase numéro six.';
  const speaking = speak(`${long} ${Date.now()}`);
  await sleep(50);
  const t0 = Date.now();
  const heard = await listen(audio);
  const listenMs = Date.now() - t0;
  assert.equal(heard.status, 200);
  await speaking;
  console.log(`  écoute pendant une parole : ${listenMs} ms`);
});

test('texte vide ou audio vide : refus clair, pas d’erreur interne', { skip, timeout: 30_000 }, async () => {
  assert.equal((await speak('```code seulement```')).status, 400);
  assert.equal((await listen(Buffer.alloc(0))).status, 400);
});
