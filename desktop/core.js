// Supervision de stella-core par l'application de bureau : démarrage, contrôle de santé,
// redémarrage automatique en cas de plantage (délais croissants), arrêt propre.
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const HEALTH_EVERY_MS = 5000;
const MAX_FAILED_CHECKS = 2;
const BACKOFF_MS = [300, 1000, 2000, 5000, 10000];

/** Emplacement du client Node : à côté du binaire une fois installé, dans le dépôt sinon. */
function loadClient(clientDir) {
  return require(path.join(clientDir, 'core-client.js'));
}

/**
 * @param {object} options
 * @param {string} options.binary   chemin de stella-core(.exe)
 * @param {string} options.clientDir dossier de core-client.js
 * @param {string} options.dataDir  dossier du journal
 * @param {string} options.logFile  journal du service
 * @param {string} [options.address] tube nommé ou socket (par défaut celui du système)
 * @param {string[]} [options.extraArgs] options supplémentaires (« --fake-drivers » pour les tests)
 * @param {(event: object) => void} [options.onEvent] événements de supervision
 */
function createCoreSupervisor({ binary, clientDir, dataDir, logFile, address, extraArgs = [], onEvent = () => {} }) {
  const { createCoreClient, DEFAULT_ADDRESS } = loadClient(clientDir);
  const where = address || DEFAULT_ADDRESS || path.join(dataDir, 'stella-core.sock');
  const client = createCoreClient({ address: where, timeoutMs: 2000 });
  let child = null;
  let stopping = false;
  let restarts = 0;
  let healthTimer = null;
  let failedChecks = 0;

  function launch() {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const out = fs.openSync(logFile, 'a');
    const args = ['--data', dataDir, ...(process.platform === 'win32' ? ['--pipe', where] : ['--socket', where]), ...extraArgs];
    const proc = spawn(binary, args, { stdio: ['ignore', out, out], windowsHide: true });
    fs.closeSync(out);
    proc.startedAt = Date.now();
    proc.on('exit', (code, signal) => {
      if (child === proc) child = null;
      if (stopping) return;
      const delay = BACKOFF_MS[Math.min(restarts, BACKOFF_MS.length - 1)];
      restarts++;
      onEvent({ type: 'crash', code: code ?? signal, restartInMs: delay });
      setTimeout(() => {
        if (!stopping) start().catch((error) => onEvent({ type: 'error', message: error.message }));
      }, delay).unref?.();
    });
    proc.on('error', (error) => onEvent({ type: 'error', message: `lancement impossible : ${error.message}` }));
    child = proc;
    return proc;
  }

  async function waitHealthy(proc, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) throw new Error(`stella-core s'est arrêté au démarrage (code ${proc.exitCode})`);
      try {
        const health = await client.health();
        if (health.status === 'ok') return health;
      } catch {
        /* pas encore prêt */
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('stella-core ne répond pas');
  }

  function watch() {
    clearInterval(healthTimer);
    healthTimer = setInterval(async () => {
      if (!child || stopping) return;
      try {
        await client.health();
        failedChecks = 0;
        restarts = 0;
      } catch {
        failedChecks++;
        if (failedChecks >= MAX_FAILED_CHECKS && child) {
          onEvent({ type: 'unresponsive' });
          failedChecks = 0;
          child.kill(); // l'événement « exit » relance le service
        }
      }
    }, HEALTH_EVERY_MS);
    healthTimer.unref?.();
  }

  async function start() {
    stopping = false;
    if (!fs.existsSync(binary)) throw new Error(`stella-core introuvable : ${binary}`);
    const started = Date.now();
    const proc = launch();
    const health = await waitHealthy(proc, 8000);
    onEvent({ type: 'ready', ms: Date.now() - started, version: health.version });
    watch();
    return { ms: Date.now() - started, version: health.version };
  }

  async function stop() {
    stopping = true;
    clearInterval(healthTimer);
    client.close();
    const proc = child;
    if (!proc) return;
    await new Promise((resolve) => {
      proc.once('exit', resolve);
      proc.kill();
      setTimeout(resolve, 3000).unref?.();
    });
  }

  return { start, stop, client, pid: () => child?.pid ?? null, address: where };
}

module.exports = { createCoreSupervisor };
