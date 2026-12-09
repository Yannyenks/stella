const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const { logger } = require('@librechat/data-schemas');

/**
 * STELLA : commandes vocales du tableau de bord (orbe), sur la machine.
 *
 * Un petit processus Python (voice/mot_cle.py, Vosk) écoute le micro et ne reconnaît que quelques
 * mots : « stop » déclenche l'arrêt d'urgence de stella-core dès le résultat partiel ; « autoriser »
 * et « refuser » répondent à la carte d'accord affichée, seulement s'il n'y en a qu'une.
 * L'écoute est désactivée par défaut et se règle depuis l'orbe ; le choix est conservé.
 */
const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const PYTHON =
  process.env.STELLA_VOICE_PYTHON || path.join(ROOT, '.runtime', 'voice', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const SCRIPT = process.env.STELLA_KEYWORD_SCRIPT || path.join(ROOT, 'voice', 'mot_cle.py');
const MODEL = process.env.STELLA_VOSK_MODEL || path.join(ROOT, '.runtime', 'voice', 'modeles', 'vosk-model-small-fr-0.22');
// Installation livrée : l'environnement Python de l'écoute est créé à la demande par uv.
const UV = process.env.STELLA_UV;
const VENV = process.env.STELLA_KEYWORD_VENV;
const REQUIREMENTS = process.env.STELLA_KEYWORD_REQUIREMENTS || path.join(ROOT, 'voice', 'ecoute-requirements.txt');
const PREFS = () => process.env.STELLA_VOICE_PREFS || path.join(os.homedir(), '.stella', 'voix.json');

function createVoiceControl({ getCore, onStop, publish, onSpotter, onValidate }) {
  let proc = null;
  let wanted = false;
  let restartTimer = null;

  let installing = null; // promesse de l'installation en cours
  let installError = null;

  const installable = () => Boolean(UV && VENV && fs.existsSync(UV) && fs.existsSync(REQUIREMENTS));
  const ready = () => fs.existsSync(PYTHON) && fs.existsSync(SCRIPT) && fs.existsSync(MODEL);
  const available = () => fs.existsSync(SCRIPT) && fs.existsSync(MODEL) && (fs.existsSync(PYTHON) || installable());
  const state = () => ({ available: available(), listening: Boolean(proc), wanted, installing: Boolean(installing), error: installError });
  const announce = () => publish('voice', { state: state() });

  function save() {
    try {
      fs.mkdirSync(path.dirname(PREFS()), { recursive: true });
      fs.writeFileSync(PREFS(), JSON.stringify({ ecoute: wanted }));
    } catch (error) {
      logger.warn(`[STELLA] préférence vocale non enregistrée : ${error.message}`);
    }
  }

  async function handle(word) {
    const core = getCore();
    if (word.commande === 'stop') {
      const started = Date.now();
      onStop();
      if (core) await core.emergencyStop('voice').catch(() => undefined);
      logger.info(`[STELLA] « stop » entendu : arrêt d'urgence (${Date.now() - started} ms après détection)`);
      return publish('voice', { heard: 'stop', state: state() });
    }
    // « Autoriser » / « Refuser » : la validation affichée à l'écran (approbation d'outil ou carte d'accord).
    if (onValidate) {
      const result = await onValidate(word.commande === 'autoriser', 'voix');
      return publish('voice', { heard: word.commande, ...result });
    }
    if (!core) return;
    // Sans relais : seulement s'il n'y a qu'une seule carte, pour ne jamais se tromper de demande.
    const pending = await core.permissions().catch(() => []);
    if (pending.length !== 1) {
      return publish('voice', { heard: word.commande, ignored: pending.length ? 'plusieurs demandes : choisissez à l’écran' : 'aucune demande en attente' });
    }
    const approve = word.commande === 'autoriser';
    await core.answer(pending[0].id, approve).catch((error) => logger.warn(`[STELLA] réponse vocale : ${error.message}`));
    publish('voice', { heard: word.commande, answered: pending[0].id });
  }

  /** Premier usage sur une installation : Python, Vosk et sounddevice (environ 15 Mo) via uv. */
  function install() {
    if (installing) return installing;
    const run = (args) =>
      new Promise((resolve, reject) => {
        const child = spawn(UV, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
        let errors = '';
        child.stderr.on('data', (d) => (errors = (errors + d).slice(-1500)));
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(errors.trim().split('\n').pop() || `code ${code}`))));
      });
    installError = null;
    installing = (async () => {
      logger.info('[STELLA] installation de l’écoute vocale (première utilisation)');
      await run(['venv', VENV, '--python', '3.11', '--quiet']);
      await run(['pip', 'install', '--python', PYTHON, '--quiet', '-r', REQUIREMENTS]);
      if (!fs.existsSync(PYTHON)) throw new Error('environnement Python introuvable après installation');
    })()
      .catch((error) => {
        installError = `Installation de l’écoute impossible : ${error.message}`;
        logger.warn(`[STELLA] ${installError}`);
        throw error;
      })
      .finally(() => {
        installing = null;
        announce();
      });
    announce();
    return installing;
  }

  function start() {
    if (proc) return;
    if (!ready()) {
      if (installable() && !fs.existsSync(PYTHON)) install().then(() => wanted && start(), () => undefined);
      return;
    }
    // Tests : un enregistrement rejoué au rythme réel remplace le micro.
    const input = process.env.STELLA_KEYWORD_FILE ? ['--fichier', process.env.STELLA_KEYWORD_FILE] : ['--micro'];
    proc = spawn(PYTHON, [SCRIPT, '--modele', MODEL, ...input], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      onSpotter?.(event);
      if (event.type === 'pret') announce();
      if (event.type === 'mot') handle(event).catch(() => undefined);
    });
    let errors = '';
    proc.stderr.on('data', (d) => (errors = (errors + d).slice(-2000)));
    proc.on('exit', (code) => {
      proc = null;
      announce();
      if (wanted && process.env.NODE_ENV !== 'test') {
        logger.warn(`[STELLA] écoute vocale arrêtée (code ${code}) ${errors.trim().split('\n').pop() ?? ''} ; nouvel essai dans 10 s`);
        restartTimer = setTimeout(start, 10_000);
        restartTimer.unref();
      }
    });
    announce();
  }

  function stop() {
    clearTimeout(restartTimer);
    proc?.kill();
    proc = null;
    announce();
  }

  return {
    state,
    install,
    /** Active ou coupe l'écoute du micro (choix de l'utilisateur, conservé). */
    setListening(value) {
      wanted = Boolean(value);
      save();
      if (wanted) start();
      else stop();
      return state();
    },
    /** Au démarrage du serveur : reprend le dernier choix de l'utilisateur. */
    restore() {
      try {
        wanted = JSON.parse(fs.readFileSync(PREFS(), 'utf8')).ecoute === true;
      } catch {
        wanted = false;
      }
      if (wanted) start();
    },
    shutdown: stop,
  };
}

module.exports = { createVoiceControl, MODEL, SCRIPT, PYTHON, VENV, UV };
