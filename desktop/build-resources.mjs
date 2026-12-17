// Prépare le contenu de l'installateur dans desktop/stage/stella (copié dans resources/stella).
//
// Règles :
// - aucun secret de la machine de développement (clés d'API, mots de passe, jetons) n'est copié :
//   le fichier d'environnement est un modèle nettoyé, et chaque installation crée ses propres secrets ;
// - aucun chemin de cette machine ne reste dans la configuration : ils sont remplacés par des
//   marqueurs (__STELLA_RES__, __STELLA_WORKSPACE__) résolus au premier lancement.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const stage = path.join(here, 'stage', 'stella');
const win = process.platform === 'win32';

/** Paquets de développement et de construction : inutiles pour faire tourner le serveur. */
const DEV_PACKAGES = [
  'typescript', '@types', 'rolldown', '@rolldown', '@oxc-parser', '@oxc-project', 'oxc-parser', 'vite', '@vitejs', 'vitest', '@vitest',
  'jest', '@jest', 'jest-environment-jsdom', 'ts-jest', 'babel-jest', 'eslint', '@eslint', '@typescript-eslint', 'prettier', 'husky', 'lint-staged',
  '@testing-library', 'msw', '@storybook', 'storybook', '@swc', 'tsdown', 'rollup', '@rollup', 'esbuild', '@esbuild', 'playwright', 'playwright-core',
  '@playwright', 'electron', 'electron-builder', '@biomejs', 'jsdom', 'workbox-build', 'vite-plugin-pwa', 'tailwindcss', 'postcss', 'autoprefixer',
];

function copy(from, to, { excludeDirs = [], excludeFiles = [] } = {}) {
  fs.mkdirSync(to, { recursive: true });
  if (win) {
    // robocopy : rapide sur de gros arbres ; codes de sortie < 8 = réussite.
    const args = [from, to, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1', '/MT:8'];
    if (excludeDirs.length) args.push('/XD', ...excludeDirs);
    if (excludeFiles.length) args.push('/XF', ...excludeFiles);
    try {
      execFileSync('robocopy', args, { stdio: 'ignore' });
    } catch (error) {
      if (error.status >= 8) throw new Error(`Copie impossible : ${from}`);
    }
  } else {
    fs.cpSync(from, to, {
      recursive: true,
      filter: (src) => !excludeDirs.some((d) => src.split(path.sep).includes(d)) && !excludeFiles.includes(path.basename(src)),
    });
  }
}

const SECRET_KEY = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDS|JWT|_URI$|CLIENT_ID|PRIVATE|SALT|COOKIE|WEBHOOK|_ID$|ADMIN_PANEL)/i;

function envTemplate() {
  // Machine de développement : son .env (nettoyé) ; machine de fabrication (CI) : le modèle public.
  const source = fs.existsSync(path.join(root, 'platform', '.env')) ? '.env' : '.env.example';
  const lines = fs.readFileSync(path.join(root, 'platform', source), 'utf8').split(/\r?\n/);
  const out = ['# Modèle d’environnement STELLA (sans aucun secret). Les secrets sont créés au premier lancement.'];
  for (const line of lines) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (!m || SECRET_KEY.test(m[1])) continue;
    out.push(`${m[1]}=${m[2].trim()}`);
  }
  // Clés des fournisseurs : saisies par chaque utilisateur (ou STELLA Cloud), jamais livrées.
  out.push('ANTHROPIC_API_KEY=user_provided', 'OPENAI_API_KEY=user_provided', 'GOOGLE_KEY=user_provided');
  // Recherche Meilisearch non livrée avec l'application de bureau.
  out.push('SEARCH=false');
  return out.join('\n') + '\n';
}

function configTemplate() {
  const forward = root.replace(/\\/g, '/');
  let yaml = fs.readFileSync(path.join(root, 'platform', 'librechat.yaml'), 'utf8');
  yaml = yaml
    .split(`${forward}/workspace`).join('__STELLA_WORKSPACE__')
    .split(`${forward}/.runtime/mcp`).join('__STELLA_RES__/runtime/mcp')
    .split(forward).join('__STELLA_RES__');
  if (yaml.includes('Lenovo')) throw new Error('Un chemin de la machine de développement reste dans librechat.yaml');
  return yaml;
}

function step(label, fn) {
  const started = Date.now();
  process.stdout.write(`• ${label}… `);
  fn();
  console.log(`${Math.round((Date.now() - started) / 1000)} s`);
}

fs.rmSync(path.join(here, 'stage'), { recursive: true, force: true });

step('serveur STELLA (code et interface)', () => {
  const p = path.join(root, 'platform');
  const s = path.join(stage, 'platform');
  copy(path.join(p, 'api'), path.join(s, 'api'), { excludeDirs: ['__tests__', 'test', 'logs'], excludeFiles: ['*.spec.js', '*.test.js'] });
  copy(path.join(p, 'client', 'dist'), path.join(s, 'client', 'dist'));
  copy(path.join(p, 'client', 'public'), path.join(s, 'client', 'public'));
  for (const pkg of fs.readdirSync(path.join(p, 'packages'))) {
    const dir = path.join(p, 'packages', pkg);
    if (!fs.existsSync(path.join(dir, 'dist'))) continue;
    copy(path.join(dir, 'dist'), path.join(s, 'packages', pkg, 'dist'));
    fs.copyFileSync(path.join(dir, 'package.json'), path.join(s, 'packages', pkg, 'package.json'));
  }
  if (fs.existsSync(path.join(p, 'config'))) copy(path.join(p, 'config'), path.join(s, 'config'));
  fs.copyFileSync(path.join(p, 'package.json'), path.join(s, 'package.json'));
  fs.writeFileSync(path.join(s, 'librechat.template.yaml'), configTemplate());
  fs.writeFileSync(path.join(s, '.env.stella-template'), envTemplate());
});

step('dépendances du serveur (sans outils de développement)', () => {
  copy(path.join(root, 'platform', 'node_modules'), path.join(stage, 'platform', 'node_modules'), {
    excludeDirs: [...DEV_PACKAGES.map((d) => path.join(root, 'platform', 'node_modules', d)), '.cache', '__tests__', 'test', 'tests', 'docs', 'example', 'examples'],
    excludeFiles: ['*.map', '*.md', '*.ts.map', 'CHANGELOG*', '*.d.ts', '*.d.mts', '*.d.cts'],
  });
});

step('bases de données et Node.js', () => {
  const rt = path.join(root, '.runtime');
  copy(path.join(rt, 'pgsql'), path.join(stage, 'runtime', 'pgsql'), { excludeDirs: ['pgAdmin 4', 'doc', 'include', 'symbols', 'StackBuilder'] });
  fs.mkdirSync(path.join(stage, 'runtime', 'mongodb', 'bin'), { recursive: true });
  fs.copyFileSync(path.join(rt, 'mongodb', 'bin', win ? 'mongod.exe' : 'mongod'), path.join(stage, 'runtime', 'mongodb', 'bin', win ? 'mongod.exe' : 'mongod'));
  fs.mkdirSync(path.join(stage, 'runtime', 'node'), { recursive: true });
  fs.copyFileSync(process.execPath, path.join(stage, 'runtime', 'node', path.basename(process.execPath)));
  // uv : installe à la demande l'outil de contrôle du bureau (windows-mcp) et son Python.
  const uv = execFileSync(win ? 'where' : 'which', ['uv'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
  fs.mkdirSync(path.join(stage, 'runtime', 'uv'), { recursive: true });
  for (const name of win ? ['uv.exe', 'uvx.exe'] : ['uv', 'uvx']) {
    const file = path.join(path.dirname(uv), name);
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(stage, 'runtime', 'uv', name));
  }
});

step('stella-core (arbitre, journal, pilotes)', () => {
  const exe = win ? 'stella-core.exe' : 'stella-core';
  const candidates = [process.env.STELLA_CORE_BIN, path.join(root, 'stella-core', 'target', 'release', exe), path.join('C:', 'stella-build', 'target', 'release', exe)].filter(Boolean);
  const binary = candidates.find((c) => fs.existsSync(c));
  if (!binary) throw new Error('stella-core introuvable : lancer « cargo build --release » dans stella-core');
  const out = path.join(stage, 'stella-core');
  fs.mkdirSync(out, { recursive: true });
  fs.copyFileSync(binary, path.join(out, exe));
  copy(path.join(root, 'stella-core', 'proto'), path.join(out, 'proto'));
  // Client Node et serveur d'outils Constellation (avec leurs dépendances).
  copy(path.join(root, 'stella-core', 'clients'), path.join(out, 'clients'));
});

step('outils de Stella (fichiers, terminal, navigateur, missions, documents, studio)', () => {
  copy(path.join(root, '.runtime', 'mcp'), path.join(stage, 'runtime', 'mcp'), { excludeFiles: ['*.map', '*.md'] });
  copy(path.join(root, 'mission-engine'), path.join(stage, 'mission-engine'), { excludeDirs: ['test'] });
  copy(path.join(root, 'document-index'), path.join(stage, 'document-index'), { excludeDirs: ['test'] });
  copy(path.join(root, 'studio'), path.join(stage, 'studio'), { excludeDirs: ['test'] });
  copy(path.join(root, 'agents-metiers'), path.join(stage, 'agents-metiers'));
  copy(path.join(here, 'seed'), path.join(stage, 'seed'));
  copy(path.join(root, 'voice'), path.join(stage, 'voice'), { excludeDirs: ['cache', '__pycache__'], excludeFiles: ['essai*.wav', 'test-serveur.mp3', 'stella-complete.wav', 'essai.py'] });
});

step('écoute des mots-clés de l’orbe (modèle Vosk, hors ligne)', () => {
  const model = path.join(root, '.runtime', 'voice', 'modeles', 'vosk-model-small-fr-0.22');
  if (!fs.existsSync(path.join(model, 'am', 'final.mdl'))) throw new Error('modèle vocal absent : lancer « node fetch-runtime.mjs »');
  copy(model, path.join(stage, 'runtime', 'vosk', 'vosk-model-small-fr-0.22'), { excludeFiles: ['README'] });
});

step('voix rapide de STELLA (Piper, français, hors ligne)', () => {
  const voice = path.join(root, '.runtime', 'piper');
  for (const f of ['fr_FR-siwis-medium.onnx', 'fr_FR-siwis-medium.onnx.json']) {
    if (!fs.existsSync(path.join(voice, f))) throw new Error(`voix Piper absente (${f}) : lancer « node fetch-runtime.mjs »`);
  }
  copy(voice, path.join(stage, 'runtime', 'piper'));
});

step('voix de Stella (convertisseur OpenVoice V2)', () => {
  const ov = path.join(root, '.runtime', 'openvoice');
  for (const f of ['converter/checkpoint.pth', 'converter/config.json', 'openvoice-main.zip']) {
    if (!fs.existsSync(path.join(ov, f))) throw new Error(`voix de Stella absente (${f})`);
  }
  copy(path.join(ov, 'converter'), path.join(stage, 'runtime', 'openvoice', 'converter'));
  fs.copyFileSync(path.join(ov, 'openvoice-main.zip'), path.join(stage, 'runtime', 'openvoice', 'openvoice-main.zip'));
});

// Contrôle final : aucun secret connu de la machine de développement dans le contenu préparé.
step('contrôle des secrets', () => {
  // .env de la plateforme et clés confiées par l'utilisateur (~/.stella/cles.env).
  const envFiles = [path.join(root, 'platform', '.env'), path.join(os.homedir(), '.stella', 'cles.env')].filter((f) => fs.existsSync(f));
  if (!envFiles.length) return; // machine de fabrication : aucun secret local à rechercher
  const env = envFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const secrets = [...env.matchAll(/^[ \t]*[A-Z_]*(KEY|SECRET|TOKEN|PASSWORD|CREDS_IV|URI)[A-Z_]*[ \t]*=[ \t]*(\S{12,})[ \t]*$/gm)]
    .map((m) => m[2].replace(/^['"]|['"]$/g, ''))
    .filter((v) => !/^(user_provided|true|false|https?:\/\/[^@]*$)/.test(v));
  const files = ['platform/.env.stella-template', 'platform/librechat.template.yaml'];
  for (const file of files) {
    const text = fs.readFileSync(path.join(stage, file), 'utf8');
    for (const secret of secrets) if (text.includes(secret)) throw new Error(`Secret trouvé dans ${file}`);
  }
});

console.log(`Contenu prêt : ${stage}`);
