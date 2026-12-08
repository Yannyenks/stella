const path = require('path');
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const {
  captureScreen,
  watchEscapeKey,
  isSendingEscape,
  getControlState,
  setControlAccess,
  takeoverAllActive,
  applyControlCommand,
} = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');

/**
 * STELLA : mode contrôle machine. État de la session (Stella a la main, en pause, vous avez la
 * main), journal des actions, accès accordés, mission en cours et vue en direct de l'écran.
 */
const router = express.Router();
router.use(requireJwtAuth);

/**
 * Lien avec stella-core (arbitre natif de Constellation), s'il tourne : reprendre la main dans
 * STELLA fige aussi l'arbitre, et l'arrêt d'urgence de stella-core (Ctrl+Alt+Échap, souris
 * secouée) fait basculer le Mode contrôle sur « Vous avez la main ».
 */
let core = null;
try {
  const { createCoreClient } = require(path.resolve(__dirname, '../../../../stella-core/clients/node/core-client.js'));
  core = createCoreClient({ timeoutMs: 3000 });
} catch (error) {
  logger.info(`[STELLA] stella-core non disponible : ${error.message}`);
}

function followCore() {
  if (!core || process.env.NODE_ENV === 'test') return;
  core
    .events((event) => {
      if (event.kind === 'emergency_stop') {
        takeoverAllActive();
        logger.info('[STELLA] arrêt d’urgence de stella-core : l’utilisateur a la main');
      }
    })
    .catch(() => setTimeout(followCore, 5000).unref());
}
followCore();

/** Répercute une commande du Mode contrôle sur stella-core (sans bloquer la réponse). */
function mirrorToCore(command) {
  if (!core) return;
  const call = command === 'takeover' || command === 'pause' ? core.emergencyStop('dashboard') : core.resume();
  call.catch(() => undefined);
}

let lastEscape = 0;
if (process.env.NODE_ENV !== 'test') {
  watchEscapeKey(onEscape);
}
function onEscape() {
  if (isSendingEscape() || Date.now() - lastEscape < 500) return;
  lastEscape = Date.now();
  const users = takeoverAllActive();
  if (users.length) logger.info('[STELLA] Touche Échap : l’utilisateur reprend la main');
}

let pool = null;
function missionsPool() {
  if (pool || !process.env.STELLA_POSTGRES_URI) return pool;
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: process.env.STELLA_POSTGRES_URI, max: 2 });
  pool.on('error', (error) => logger.warn('[STELLA] missions :', error.message));
  return pool;
}

/** Mission la plus récente encore ouverte (ou terminée depuis moins de 30 minutes), avec ses étapes. */
async function currentMission() {
  const db = missionsPool();
  if (!db) return null;
  try {
    const { rows } = await db.query(
      `SELECT id, objective, status, updated_at FROM missions
        WHERE (status IN ('planifiee','en_cours','bloquee') AND updated_at > now() - interval '12 hours')
           OR updated_at > now() - interval '30 minutes'
        ORDER BY (status IN ('planifiee','en_cours','bloquee')) DESC, updated_at DESC LIMIT 1`,
    );
    if (!rows.length) return null;
    const mission = rows[0];
    const steps = await db.query(
      `SELECT id, position, title, agent, status, attempts, summary FROM mission_steps
        WHERE mission_id = $1 ORDER BY position`,
      [mission.id],
    );
    return { ...mission, steps: steps.rows };
  } catch (error) {
    if (error.code !== '42P01') logger.warn('[STELLA] lecture de la mission :', error.message);
    return null;
  }
}

router.get('/control', async (req, res) => {
  res.json({ ...getControlState(req.user.id), mission: await currentMission() });
});

router.post('/control/:command', (req, res) => {
  const { command } = req.params;
  if (!['pause', 'resume', 'takeover', 'handback'].includes(command)) {
    return res.status(400).json({ message: 'Commande inconnue.' });
  }
  const state = applyControlCommand(req.user.id, command);
  mirrorToCore(command);
  res.json(state);
});

router.put('/control/access', (req, res) => {
  res.json(setControlAccess(req.user.id, req.body ?? {}));
});

router.get('/control/screen', async (req, res) => {
  const width = Math.min(Math.max(Number(req.query.width) || 1280, 320), 1920);
  const frame = await captureScreen(width);
  if (!frame) {
    return res.status(503).json({ message: "La vue de l'écran n'est disponible que sur Windows pour le moment." });
  }
  res.set('Cache-Control', 'no-store').json(frame);
});

module.exports = router;
