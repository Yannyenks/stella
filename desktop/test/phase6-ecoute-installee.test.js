// Phase 6 : sur une installation livrée, l'écoute de l'orbe s'installe à la demande (uv, Python,
// Vosk, sounddevice) dans un dossier vide, puis reconnaît « stop » avec le modèle livré.
// Nécessite uv et un accès à Internet (comme sur le PC d'un utilisateur au premier usage).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const root = path.join(__dirname, '..', '..');
const win = process.platform === 'win32';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-ecoute-'));

function findUv() {
  try {
    return execFileSync(win ? 'where' : 'which', ['uv'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
  } catch {
    return null;
  }
}
const uv = process.env.STELLA_UV || findUv();
const model = path.join(root, '.runtime', 'voice', 'modeles', 'vosk-model-small-fr-0.22');
const clip = path.join(__dirname, 'fixtures', 'voix', 'stop.wav');
const skip = !uv || !fs.existsSync(model) ? 'uv ou modèle vocal absent' : false;

test.after(() => fs.rmSync(work, { recursive: true, force: true }));

test('installation à la demande puis « stop » reconnu', { skip, timeout: 600_000 }, async () => {
  const venv = path.join(work, 'ecoute');
  Object.assign(process.env, {
    STELLA_UV: uv,
    STELLA_KEYWORD_VENV: venv,
    STELLA_VOICE_PYTHON: path.join(venv, win ? 'Scripts/python.exe' : 'bin/python'),
    STELLA_VOSK_MODEL: model,
    STELLA_VOICE_PREFS: path.join(work, 'voix.json'),
  });
  const { createVoiceControl, PYTHON } = require(path.join(root, 'platform', 'api', 'server', 'services', 'stellaVoice.js'));
  const published = [];
  const voice = createVoiceControl({ getCore: () => null, onStop: () => undefined, publish: (type, data) => published.push(data) });

  assert.equal(fs.existsSync(PYTHON), false, 'rien d’installé au départ');
  assert.equal(voice.state().available, true, 'installable : l’orbe est proposée');
  const t0 = Date.now();
  await voice.install();
  console.log(`  installation : ${Math.round((Date.now() - t0) / 1000)} s`);
  assert.ok(fs.existsSync(PYTHON));
  assert.ok(published.some((p) => p.state?.installing), 'l’orbe affiche l’installation');
  assert.equal(voice.state().error, null);

  if (fs.existsSync(clip)) {
    const r = spawnSync(PYTHON, [path.join(root, 'voice', 'mot_cle.py'), '--modele', model, '--fichier', clip], { encoding: 'utf8', timeout: 60_000 });
    assert.match(r.stdout, /"commande": "stop"/, r.stderr.slice(-500));
  }
});
