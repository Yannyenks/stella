// Phase 6 : la vue Constellation en 3D tient la cible du cahier (60 images/s, au moins 55 en
// médiane) avec 8 agents, dans Electron, sur le processeur graphique de ce PC.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const platform = path.join(__dirname, '..', '..', 'platform');
const electron = require('electron'); // chemin de l'exécutable Electron
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-ciel-'));

async function bundle() {
  const rolldownPath = require.resolve('rolldown', { paths: [require.resolve('vite', { paths: [platform] })] });
  const { rolldown } = await import(`file:///${rolldownPath.split(path.sep).join('/')}`);
  const build = await rolldown({
    input: path.join(__dirname, 'fixtures', 'ciel-banc.tsx'),
    platform: 'browser',
    resolve: { modules: ['node_modules', path.join(platform, 'client', 'node_modules'), path.join(platform, 'node_modules')] },
    transform: { jsx: { runtime: 'automatic' }, define: { 'process.env.NODE_ENV': '"production"' } },
    logLevel: 'silent',
  });
  await build.write({ file: path.join(work, 'banc.js'), format: 'iife', minify: true });
  fs.writeFileSync(
    path.join(work, 'banc.html'),
    '<!doctype html><meta charset="utf-8"><style>html,body,#racine{margin:0;height:100%;background:#07030f}.cst-sky{height:100%}</style><div id="racine"></div><script src="banc.js"></script>',
  );
}

test.after(() => fs.rmSync(work, { recursive: true, force: true }));

test('Constellation 3D : au moins 55 images/s en médiane avec 8 agents', { timeout: 120_000 }, async () => {
  await bundle();
  const main = path.join(__dirname, 'fixtures', 'ciel-electron.js');
  const out = await new Promise((resolve, reject) => {
    // Lancé depuis un éditeur, ELECTRON_RUN_AS_NODE ferait tourner Electron comme un simple Node.
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electron, [main, path.join(work, 'banc.html')], { stdio: ['ignore', 'pipe', 'pipe'], env });
    let text = '';
    child.stdout.on('data', (d) => (text += d));
    child.stderr.on('data', (d) => (text += d));
    child.on('exit', () => resolve(text));
    child.on('error', reject);
  });
  const line = out.split('\n').find((l) => l.startsWith('RESULTAT '));
  assert.ok(line, `pas de mesure : ${out.slice(-500)}`);
  const { fps, webgl } = JSON.parse(line.slice(9));
  // Les deux premières secondes (chargement, compilation des shaders) ne comptent pas.
  const samples = fps.slice(2).sort((a, b) => a - b);
  assert.ok(samples.length >= 4, `trop peu d'échantillons : ${fps.length}`);
  const median = samples[Math.floor(samples.length / 2)];
  console.log(`  images/s : médiane ${median.toFixed(1)}, min ${samples[0].toFixed(1)}, max ${samples.at(-1).toFixed(1)} (WebGL : ${webgl})`);
  assert.ok(median >= 55, `médiane ${median.toFixed(1)} images/s`);
});
