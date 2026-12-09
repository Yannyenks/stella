// Phase 6 : commandes vocales de l'orbe, entièrement locales. « Stop » arrête tous les agents en
// moins de 200 ms après la fin du mot ; « autoriser » répond à la carte d'accord unique ; une phrase
// ordinaire ne déclenche rien. Enregistrements faits avec la voix de STELLA (non versionnés : ils
// sont recréés par le serveur vocal s'ils manquent ; sans lui, le test est ignoré).
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createCoreSupervisor } = require('../core');

const root = path.join(__dirname, '..', '..');
const clips = path.join(__dirname, 'fixtures', 'voix');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-voix-'));
process.env.STELLA_VOICE_PREFS = path.join(dataDir, 'voix.json');
const { createVoiceControl, MODEL, PYTHON } = require(path.join(root, 'platform', 'api', 'server', 'services', 'stellaVoice.js'));

const sup = createCoreSupervisor({
  binary: process.env.STELLA_CORE_BIN || 'C:/stella-build/target/release/stella-core.exe',
  clientDir: path.join(root, 'stella-core', 'clients', 'node'),
  dataDir,
  logFile: path.join(dataDir, 'core.log'),
  address: String.raw`\\.\pipe\stella-core-voix-` + process.pid,
  extraArgs: ['--fake-drivers'],
});
const c = sup.client;

const PHRASES = {
  stop: 'stop',
  arrete: 'Arrete tout !',
  autoriser: 'Autoriser.',
  neutre: 'Il fait beau, nous irons au marche demain matin.',
  neutre2: "Peux-tu ouvrir le rapport des ventes, s'il te plait ?",
  neutre3: 'Envoie la facture a Moussa avant midi.',
  neutre4: 'Stoppe la musique, puis continue le tableau.',
};

/** Crée les enregistrements manquants avec la voix de STELLA (WAV 16 kHz mono). */
async function ensureClips() {
  fs.mkdirSync(clips, { recursive: true });
  for (const [name, text] of Object.entries(PHRASES)) {
    const wav = path.join(clips, `${name}.wav`);
    if (fs.existsSync(wav)) continue;
    const res = await fetch('http://127.0.0.1:8890/v1/audio/speech', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: text, voice: 'stella' }),
      signal: AbortSignal.timeout(300_000),
    });
    if (!res.ok) throw new Error(`serveur vocal : ${res.status}`);
    const mp3 = path.join(clips, `${name}.mp3`);
    fs.writeFileSync(mp3, Buffer.from(await res.arrayBuffer()));
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', mp3, '-ar', '16000', '-ac', '1', '-sample_fmt', 's16', wav]);
    fs.rmSync(mp3);
  }
}

/** Fin du dernier mot (ms) : dernière fenêtre de 20 ms au-dessus du bruit de fond. */
function wordEndMs(file) {
  const buf = fs.readFileSync(file);
  const data = buf.indexOf('data');
  const pcm = new Int16Array(buf.buffer.slice(buf.byteOffset + data + 8));
  let end = 0;
  for (let i = 0; i + 320 <= pcm.length; i += 320) {
    let sum = 0;
    for (let k = i; k < i + 320; k++) sum += pcm[k] * pcm[k];
    if (Math.sqrt(sum / 320) > 800) end = i + 320;
  }
  return (end / 16000) * 1000;
}

/** Joue un enregistrement dans l'écoute de l'orbe ; renvoie les événements du détecteur. */
async function play(name, { until } = {}) {
  process.env.STELLA_KEYWORD_FILE = path.join(clips, `${name}.wav`);
  const spotter = [];
  const published = [];
  let stoppedAt = null;
  const voice = createVoiceControl({
    getCore: () => c,
    onStop: () => undefined,
    publish: (type, data) => {
      published.push({ type, ...data, at: Date.now() });
      if (data.heard === 'stop') stoppedAt = Date.now();
    },
    onSpotter: (e) => spotter.push(e),
  });
  voice.setListening(true);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !spotter.some((e) => e.type === 'fin') && !(until && until(published))) await new Promise((r) => setTimeout(r, 20));
  // Laisse le temps à la réponse (carte, arrêt) d'aboutir.
  await new Promise((r) => setTimeout(r, 300));
  voice.setListening(false);
  return { spotter, published, stoppedAt };
}

let skip = process.platform !== 'win32' || !fs.existsSync(PYTHON) || !fs.existsSync(MODEL);

test.before(async () => {
  if (skip) return;
  try {
    await ensureClips();
  } catch (error) {
    console.log(`  enregistrements indisponibles (${error.message}) : test ignoré`);
    skip = true;
    return;
  }
  await sup.start();
});

// Chaque test repart d'un core sans arrêt d'urgence, même si le précédent a échoué.
test.beforeEach(async () => {
  if (!skip) await c.resume().catch(() => undefined);
});

test.after(async () => {
  if (!skip) await sup.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('« Stop » : arrêt d’urgence en moins de 200 ms après la fin du mot', { skip: skip && 'environnement vocal absent' }, async (t) => {
  if (skip) return t.skip('enregistrements indisponibles');
  await c.resume();
  const { spotter, stoppedAt } = await play('stop', { until: (p) => p.some((x) => x.heard === 'stop') });
  const debut = spotter.find((e) => e.type === 'debut');
  const mot = spotter.find((e) => e.type === 'mot' && e.commande === 'stop');
  assert.ok(debut && mot, 'mot « stop » reconnu');
  assert.ok(stoppedAt, 'arrêt déclenché');
  const wordEnd = debut.t + wordEndMs(path.join(clips, 'stop.wav'));
  const latency = stoppedAt - wordEnd;
  console.log(`  fin du mot → reconnu : ${mot.t - wordEnd} ms ; fin du mot → agents arrêtés : ${latency} ms`);
  assert.ok(latency < 200, `${latency} ms`);
  assert.equal((await c.getState()).emergencyStop, true);
  await c.resume();

  // « Arrête tout ! » : arrêt dès « arrête ».
  const again = await play('arrete', { until: (p) => p.some((x) => x.heard === 'stop') });
  assert.ok(again.stoppedAt, '« arrête » reconnu');
  assert.equal((await c.getState()).emergencyStop, true);
  await c.resume();
});

test('« Autoriser » : répond à la seule carte d’accord affichée', { skip: skip && 'environnement vocal absent' }, async (t) => {
  if (skip) return t.skip('enregistrements indisponibles');
  const ask = await c.submit({
    agent: 'nova',
    screen: 'virt-1',
    level: 'accessibility',
    target: { app: 'outlook.exe', role: 'button', name: 'Envoyer' },
    op: 'invoke',
    args: {},
    intent: 'Envoyer le devis au client',
    reversible: true,
    inverse: { op: 'noop', target: {}, args: {} },
    external_effect: true,
  });
  assert.equal(ask.decision, 'ask');
  await play('autoriser', { until: (p) => p.some((x) => x.answered) });
  assert.equal(await c.permissionStatus(ask.permissionId), 'approved');
});

test('phrases ordinaires (même « Stoppe la musique… ») : rien n’est déclenché', { skip: skip && 'environnement vocal absent' }, async (t) => {
  if (skip) return t.skip('enregistrements indisponibles');
  for (const clip of ['neutre', 'neutre2', 'neutre3', 'neutre4']) {
    const { spotter } = await play(clip);
    assert.deepEqual(spotter.filter((e) => e.type === 'mot'), [], clip);
  }
  assert.equal((await c.getState()).emergencyStop, false);
});
