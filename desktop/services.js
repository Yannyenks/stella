// Démarrage et arrêt des services de STELLA (PostgreSQL, MongoDB, voix, serveur), sur Windows,
// macOS et Linux. Remplace start-stella.ps1 / stop-stella.ps1 pour l'application de bureau.
//
// Deux dispositions :
// - développement : les fichiers de ce dépôt (../platform, ../.runtime) ;
// - installée : les ressources de l'application (resources/stella) et les données de l'utilisateur
//   (dossier de données de l'application), initialisées au premier lancement (bases, secrets).
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { createCoreSupervisor } = require('./core');

const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('error', () => resolve(false));
    socket.setTimeout(800, () => (socket.destroy(), resolve(false)));
  });
}

async function waitPort(port, seconds, isAlive = () => true) {
  for (let i = 0; i < seconds * 2; i++) {
    if (await portOpen(port)) return true;
    if (!isAlive()) return false;
    await sleep(500);
  }
  return false;
}

/** Lit un fichier .env (clé=valeur) sans dépendance. */
function readEnv(file) {
  const env = {};
  if (!fs.existsSync(file)) return env;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

/** Clés d'API confiées par l'utilisateur, rangées par domaine (jamais dans Git ni l'installateur). */
function keysFile() {
  return process.env.STELLA_KEYS_FILE || path.join(os.homedir(), '.stella', 'cles.env');
}

function layout({ packaged, resourcesPath, userData, devRoot }) {
  if (!packaged) {
    const rt = path.join(devRoot, '.runtime');
    return {
      packaged,
      root: devRoot,
      app: path.join(devRoot, 'platform'),
      bin: { pg: path.join(rt, 'pgsql', 'bin'), mongo: path.join(rt, 'mongodb', 'bin'), node: process.env.STELLA_NODE || 'node' },
      voicePython: path.join(rt, 'voice', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
      voiceDir: path.join(devRoot, 'voice'),
      piperModel: path.join(rt, 'piper', 'fr_FR-siwis-medium.onnx'),
      openvoiceDir: path.join(rt, 'openvoice', 'converter'),
      data: rt,
      envFile: path.join(devRoot, 'platform', '.env'),
      logs: rt,
      core: {
        binary: process.env.STELLA_CORE_BIN || path.join('C:', 'stella-build', 'target', 'release', exe('stella-core')),
        clientDir: path.join(devRoot, 'stella-core', 'clients', 'node'),
        dataDir: path.join(rt, 'core'),
        // Bureaux parallèles : dans l'espace de travail, là où les outils de fichiers des agents ont accès.
        extraArgs: ['--branches', path.join(devRoot, 'workspace', '.stella-branches')],
      },
    };
  }
  const res = path.join(resourcesPath, 'stella');
  const data = path.join(userData, 'donnees');
  return {
    packaged,
    userData,
    root: res,
    app: path.join(res, 'platform'),
    bin: { pg: path.join(res, 'runtime', 'pgsql', 'bin'), mongo: path.join(res, 'runtime', 'mongodb', 'bin'), node: path.join(res, 'runtime', 'node', exe('node')) },
    voicePython: path.join(userData, 'voix', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
    voiceDir: path.join(res, 'voice'),
    piperModel: path.join(res, 'runtime', 'piper', 'fr_FR-siwis-medium.onnx'),
    voiceCache: path.join(data, 'voix-cache'),
    openvoiceDir: path.join(res, 'runtime', 'openvoice', 'converter'),
    openvoiceZip: path.join(res, 'runtime', 'openvoice', 'openvoice-main.zip'),
    uv: path.join(res, 'runtime', 'uv', process.platform === 'win32' ? 'uv.exe' : 'uv'),
    data,
    envFile: path.join(data, 'stella.env'),
    logs: path.join(data, 'journaux'),
    core: {
      binary: path.join(res, 'stella-core', exe('stella-core')),
      clientDir: path.join(res, 'stella-core', 'clients', 'node'),
      dataDir: path.join(data, 'core'),
      extraArgs: ['--branches', path.join(os.homedir(), 'Documents', 'STELLA', '.stella-branches')],
    },
  };
}

/**
 * Premier lancement d'une installation : bases de données vides et secrets propres à cette machine.
 * Rien n'est jamais copié depuis la machine de développement.
 */
function firstRun(L, report) {
  if (!L.packaged || fs.existsSync(L.envFile)) return;
  report('Première installation : préparation de vos données…');
  fs.mkdirSync(L.logs, { recursive: true });
  const pgPassword = crypto.randomBytes(18).toString('base64url');
  const pwFile = path.join(L.data, 'pg-pass.tmp');
  fs.writeFileSync(pwFile, pgPassword);
  const init = spawnSync(path.join(L.bin.pg, exe('initdb')), ['-D', path.join(L.data, 'pgdata'), '-U', 'stella', '-A', 'scram-sha-256', '--pwfile', pwFile, '-E', 'UTF8', '--locale=C'], { encoding: 'utf8' });
  fs.rmSync(pwFile, { force: true });
  if (init.status !== 0) throw new Error(`Initialisation de PostgreSQL impossible : ${init.stderr || init.stdout}`);
  fs.appendFileSync(path.join(L.data, 'pgdata', 'postgresql.conf'), "\nport = 5433\nlisten_addresses = '127.0.0.1'\n");
  fs.mkdirSync(path.join(L.data, 'mongodata'), { recursive: true });
  const hex = (n) => crypto.randomBytes(n).toString('hex');
  const template = readEnv(path.join(L.app, '.env.stella-template'));
  const env = {
    ...template,
    HOST: '127.0.0.1',
    PORT: '3080',
    DOMAIN_CLIENT: 'http://localhost:3080',
    DOMAIN_SERVER: 'http://localhost:3080',
    MONGO_URI: 'mongodb://127.0.0.1:27017/stella',
    // Base « postgres » créée par initdb : pas besoin de createdb (absent de certaines distributions).
    STELLA_POSTGRES_URI: `postgresql://stella:${pgPassword}@127.0.0.1:5433/postgres`,
    CREDS_KEY: hex(32),
    CREDS_IV: hex(16),
    JWT_SECRET: hex(32),
    JWT_REFRESH_SECRET: hex(32),
    MEILI_MASTER_KEY: hex(16),
  };
  fs.writeFileSync(L.envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
}

/** Configuration de l'installation : chemins de cette machine substitués aux marqueurs du modèle. */
function writeConfig(L) {
  const workspace = path.join(os.homedir(), 'Documents', 'STELLA');
  fs.mkdirSync(path.join(workspace, 'navigateur'), { recursive: true });
  const yaml = fs
    .readFileSync(path.join(L.app, 'librechat.template.yaml'), 'utf8')
    .split('__STELLA_WORKSPACE__').join(workspace.split(path.sep).join('/'))
    .split('__STELLA_RES__').join(L.root.split(path.sep).join('/'));
  const file = path.join(L.data, 'librechat.yaml');
  fs.writeFileSync(file, yaml);
  return file;
}

function createServices({ packaged, resourcesPath, userData, devRoot, onStatus = () => {}, onCoreReady = () => {} }) {
  const L = layout({ packaged, resourcesPath, userData, devRoot });
  const children = [];
  const report = (text) => onStatus(text);

  function launch(name, command, args, opts = {}) {
    fs.mkdirSync(L.logs, { recursive: true });
    const logFile = path.join(L.logs, `${name}.log`);
    const out = fs.openSync(logFile, 'a');
    const note = (text) => fs.appendFileSync(logFile, `
[STELLA] ${new Date().toISOString()} ${text}
`);
    note(`démarrage : ${command} ${args.join(' ')}`);
    const child = spawn(command, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdio: ['ignore', out, out], windowsHide: true, detached: false });
    child.stellaName = name;
    child.on('exit', (code, signal) => {
      child.exited = true;
      note(`processus arrêté (code ${code ?? signal})`);
    });
    child.on('error', (error) => {
      child.exited = true;
      note(`lancement impossible : ${error.message}`);
    });
    children.push(child);
    return child;
  }

  async function startPostgres() {
    if (await portOpen(5433)) return report('PostgreSQL déjà démarré');
    report('Démarrage de la base de données…');
    const pgData = path.join(L.data, 'pgdata');
    spawnSync(path.join(L.bin.pg, exe('pg_ctl')), ['-D', pgData, '-l', path.join(L.logs, 'pg.log'), '-w', '-t', '60', 'start'], { windowsHide: true, stdio: 'ignore' });
    if (!(await waitPort(5433, 60))) throw new Error('PostgreSQL ne démarre pas (voir pg.log)');
    L.ownPostgres = true;
  }

  async function startMongo() {
    if (await portOpen(27017)) return report('MongoDB déjà démarré');
    report('Démarrage du stockage des conversations…');
    const child = launch('mongod', path.join(L.bin.mongo, exe('mongod')), ['--dbpath', path.join(L.data, 'mongodata'), '--bind_ip', '127.0.0.1', '--port', '27017', '--quiet']);
    if (!(await waitPort(27017, 60, () => !child.exited))) throw new Error('MongoDB ne démarre pas (voir mongod.log)');
  }

  let voiceInstall = null;

  /**
   * Installation livrée : l'environnement de la voix (Piper + Whisper, sans PyTorch, ~150 Mo) est
   * créé par uv au premier démarrage, en arrière-plan ; STELLA est utilisable pendant ce temps.
   */
  function installVoice() {
    if (voiceInstall) return voiceInstall;
    const requirements = path.join(L.voiceDir, 'voix-requirements.txt');
    const run = (args) =>
      new Promise((resolve, reject) => {
        const child = spawn(L.uv, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
        let errors = '';
        child.stderr.on('data', (d) => (errors = (errors + d).slice(-1500)));
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(errors.trim().split('\n').pop() || `code ${code}`))));
      });
    voiceInstall = (async () => {
      if (!fs.existsSync(L.uv) || !fs.existsSync(requirements)) throw new Error('uv ou voix-requirements.txt absent');
      await run(['venv', path.dirname(path.dirname(L.voicePython)), '--python', '3.11', '--quiet']);
      await run(['pip', 'install', '--python', L.voicePython, '--quiet', '-r', requirements]);
    })().finally(() => {
      voiceInstall = null;
    });
    return voiceInstall;
  }

  let cloneInstall = null;

  /**
   * Voix de Stella (OpenVoice) sur une installation : PyTorch et le convertisseur s'installent en
   * arrière-plan après la voix rapide ; le serveur vocal les utilise dès qu'ils sont là.
   */
  function installClonedVoice() {
    if (cloneInstall || !L.packaged || !L.openvoiceZip) return cloneInstall;
    const marker = path.join(path.dirname(path.dirname(L.voicePython)), 'voix-clonee.ok');
    const requirements = path.join(L.voiceDir, 'voix-clonee-requirements.txt');
    if (fs.existsSync(marker) || !fs.existsSync(requirements) || !fs.existsSync(L.openvoiceZip)) return null;
    const run = (args) =>
      new Promise((resolve, reject) => {
        const child = spawn(L.uv, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
        let errors = '';
        child.stderr.on('data', (d) => (errors = (errors + d).slice(-1500)));
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(errors.trim().split('\n').pop() || `code ${code}`))));
      });
    cloneInstall = (async () => {
      await run(['pip', 'install', '--python', L.voicePython, '--quiet', '-r', requirements]);
      await run(['pip', 'install', '--python', L.voicePython, '--quiet', '--no-deps', L.openvoiceZip]);
      fs.writeFileSync(marker, new Date().toISOString());
    })()
      .catch((error) => fs.appendFileSync(path.join(L.logs, 'voix.log'), `Voix de Stella non installée : ${error.message}\n`))
      .finally(() => {
        cloneInstall = null;
      });
    return cloneInstall;
  }

  async function startVoice() {
    if (await portOpen(8890)) return;
    if (!fs.existsSync(L.voicePython)) {
      if (!L.packaged) return;
      report('Installation de la voix de STELLA (première utilisation)…');
      installVoice()
        .then(() => startVoice())
        .catch((error) => fs.appendFileSync(path.join(L.logs, 'voix.log'), `Installation de la voix impossible : ${error.message}\n`));
      return;
    }
    const env = { PYTHONIOENCODING: 'utf-8', HF_HUB_DISABLE_SYMLINKS_WARNING: '1', STELLA_PIPER_MODEL: L.piperModel, STELLA_OPENVOICE_DIR: L.openvoiceDir };
    installClonedVoice();
    if (L.voiceCache) env.STELLA_VOICE_CACHE = L.voiceCache;
    launch('voix', L.voicePython, ['server.py'], { cwd: L.voiceDir, env });
  }

  async function startServer() {
    if (await portOpen(3080)) return report('Serveur STELLA déjà démarré');
    report('Démarrage de STELLA…');
    // Clés confiées par l'utilisateur (NVIDIA par domaine…) : hors du dépôt et des installateurs,
    // dans ~/.stella/cles.env ; la configuration de STELLA garde la priorité.
    const env = { ...readEnv(keysFile()), ...readEnv(L.envFile), NODE_ENV: 'production', STELLA_DESKTOP: '1' };
    // Agents en parallèle : jusqu'à 10 réponses simultanées par utilisateur (2 par défaut dans la
    // plateforme, ce qui refusait une 3e tâche tant que les autres finissaient).
    env.CONCURRENT_MESSAGE_MAX = process.env.STELLA_MESSAGES_SIMULTANES || env.STELLA_MESSAGES_SIMULTANES || '10';
    if (L.packaged) {
      env.CONFIG_PATH = writeConfig(L);
      env.STELLA_SEED_AGENTS = path.join(L.root, 'seed', 'agents.json');
      // Orbe vocal : modèle livré ; petit environnement Python installé à la demande par uv.
      env.STELLA_VOSK_MODEL = path.join(L.root, 'runtime', 'vosk', 'vosk-model-small-fr-0.22');
      env.STELLA_KEYWORD_SCRIPT = path.join(L.voiceDir, 'mot_cle.py');
      env.STELLA_KEYWORD_REQUIREMENTS = path.join(L.voiceDir, 'ecoute-requirements.txt');
      env.STELLA_KEYWORD_VENV = path.join(L.userData, 'ecoute');
      env.STELLA_VOICE_PYTHON = path.join(L.userData, 'ecoute', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
      env.STELLA_UV = path.join(L.root, 'runtime', 'uv', process.platform === 'win32' ? 'uv.exe' : 'uv');
      // Livrables des missions orchestrées : dans l'espace de travail de l'utilisateur.
      env.STELLA_MISSIONS_DIR = path.join(os.homedir(), 'Documents', 'STELLA', 'missions');
      // Node.js et uv livrés avec STELLA : utilisés par les outils (serveurs MCP).
      const extra = [path.dirname(L.bin.node), path.join(L.root, 'runtime', 'uv')];
      const key = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH';
      env[key] = [...extra, process.env[key] || ''].join(path.delimiter);
    }
    const child = launch('serveur', L.bin.node, ['api/server/index.js'], { cwd: L.app, env });
    // Premier démarrage après installation : les fichiers sont lus pour la première fois, ce qui peut
    // prendre plusieurs minutes sur un disque lent.
    const slow = setTimeout(() => report('Premier démarrage : cela peut prendre quelques minutes…'), 45_000);
    const up = await waitPort(3080, 900, () => !child.exited);
    clearTimeout(slow);
    if (!up) throw new Error('Le serveur STELLA ne démarre pas (voir serveur.log)');
  }

  let core = null;
  /** stella-core (arbitre, journal, pilotes) : facultatif tant que le binaire n'est pas livré. */
  async function startCore() {
    if (!fs.existsSync(L.core.binary)) return;
    report('Démarrage de l’arbitre de Stella…');
    core = createCoreSupervisor({
      ...L.core,
      logFile: path.join(L.logs, 'stella-core.log'),
      onEvent: (e) => {
        fs.appendFileSync(path.join(L.logs, 'stella-core.log'), `
[STELLA] ${new Date().toISOString()} ${JSON.stringify(e)}
`);
        if (e.type === 'ready') onCoreReady();
      },
    });
    await core.start();
  }

  return {
    layout: L,
    core: () => core,
    async start() {
      firstRun(L, report);
      await startCore();
      await startPostgres();
      await startMongo();
      await startVoice();
      await startServer();
      report('STELLA est prête');
    },
    /** Arrêt propre : serveur et voix, puis bases (vidage sur disque). */
    async stop() {
      await core?.stop();
      for (const child of children.reverse()) {
        if (child.exited) continue;
        if (child.stellaName === 'mongod') continue;
        child.kill();
      }
      const mongo = children.find((c) => c.stellaName === 'mongod' && !c.exited);
      if (mongo) {
        if (process.platform === 'win32') mongo.kill();
        else mongo.kill('SIGTERM');
        for (let i = 0; i < 20 && !mongo.exited; i++) await sleep(250);
      }
      // PostgreSQL n'est arrêté que si c'est l'application qui l'a démarré.
      if (L.ownPostgres) {
        spawnSync(path.join(L.bin.pg, exe('pg_ctl')), ['-D', path.join(L.data, 'pgdata'), '-m', 'fast', 'stop'], { windowsHide: true, stdio: 'ignore' });
      }
    },
    owned: () => children.length > 0,
  };
}

module.exports = { createServices, portOpen, readEnv };
