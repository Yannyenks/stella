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
  setFileSnapshotter,
  setProtectedFolders,
} = require('@librechat/api');
const { requireJwtAuth } = require('~/server/middleware');
const { attachLive, issueTicket, publish } = require('~/server/services/stellaLive');
const { createVoiceControl } = require('~/server/services/stellaVoice');
const { createRemote } = require('~/server/services/stellaRemote');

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

// Fichiers modifiés par les agents : sauvegarde chiffrée dans stella-core avant écriture.
if (core && process.env.NODE_ENV !== 'test') {
  setFileSnapshotter((file, agent, intent) => core.snapshotFile(file, { agent, intent }));

  // Bureaux parallèles : tant qu'un dossier est en exploration, son original n'est pas modifiable.
  let exploring = [];
  const refreshExploring = () =>
    core
      .branchSets()
      .then((sets) => {
        exploring = sets.filter((s) => s.status === 'exploring').map((s) => s.folder);
      })
      .catch(() => undefined);
  refreshExploring();
  setInterval(refreshExploring, 3000).unref();
  setProtectedFolders(() => exploring);
}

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

/** Voir ou déplacer les fenêtres du PC qui héberge STELLA : réservé à l'administrateur. */
function hostOnly(req, res, next) {
  if (req.user?.role !== 'ADMIN') {
    return res.status(403).json({ message: "Réservé à l'administrateur de ce poste." });
  }
  next();
}

router.get('/control/screen', hostOnly, async (req, res) => {
  const width = Math.min(Math.max(Number(req.query.width) || 1280, 320), 1920);
  const frame = await captureScreen(width);
  if (!frame) {
    return res.status(503).json({ message: "La vue de l'écran n'est disponible que sur Windows pour le moment." });
  }
  res.set('Cache-Control', 'no-store').json(frame);
});

// ── Constellation : mur d'écrans (agents, captures, écrans invisibles, téléportation) ──
const coreError = (res, error) =>
  res.status(503).json({ message: `Arbitre stella-core indisponible : ${error.message}` });

router.get('/constellation/agents', hostOnly, async (req, res) => {
  if (!core) return res.json({ available: false, agents: [], screens: [] });
  try {
    const [agents, screens] = await Promise.all([core.agents(), core.screens()]);
    res.set('Cache-Control', 'no-store').json({ available: true, agents, screens });
  } catch (error) {
    coreError(res, error);
  }
});

router.get('/constellation/frame/:window', hostOnly, async (req, res) => {
  if (!core) return res.sendStatus(503);
  const window = Number(req.params.window);
  const width = Math.min(Math.max(Number(req.query.w) || 480, 160), 1920);
  if (!Number.isSafeInteger(window) || window <= 0) return res.status(400).json({ message: 'Fenêtre invalide.' });
  try {
    const frame = await core.capture(window, width);
    res.set('Cache-Control', 'no-store');
    res.set('X-Stella-Screen', frame.screenId || 'real');
    // Image inchangée : rien à renvoyer, le navigateur garde la précédente.
    if (!frame.changed || !frame.jpeg?.length) return res.sendStatus(204);
    res.type('image/jpeg').send(Buffer.from(frame.jpeg));
  } catch (error) {
    res.status(404).json({ message: error.message });
  }
});

/** Envoie une fenêtre sur un écran invisible (créé au besoin) ou la ramène sur l'écran réel. */
router.post('/constellation/window/:window', hostOnly, async (req, res) => {
  if (!core) return res.sendStatus(503);
  const window = Number(req.params.window);
  const target = String(req.body?.screen || 'real');
  if (!Number.isSafeInteger(window) || window <= 0) return res.status(400).json({ message: 'Fenêtre invalide.' });
  try {
    let screen = target;
    if (target === 'invisible') {
      const screens = await core.screens();
      screen = screens.find((s) => s.kind === 'virtual')?.id ?? (await core.createScreen(1920, 1080)).find((s) => s.kind === 'virtual').id;
    }
    const screens = await core.moveWindow(window, screen);
    if (req.body?.takeover) {
      applyControlCommand(req.user.id, 'takeover');
      mirrorToCore('takeover');
    }
    res.json({ screen, screens });
  } catch (error) {
    res.status(409).json({ message: error.message });
  }
});

// ── Phase 4 : contrôle utilisateur (frise, demandes d'accord, règles, coffre) ──
const coreCall = (handler) => async (req, res) => {
  if (!core) return res.status(503).json({ message: 'Arbitre stella-core indisponible.' });
  try {
    await handler(req, res);
  } catch (error) {
    const status = error.code === 5 ? 404 : error.code === 3 || error.code === 9 ? 400 : 503;
    res.status(status).json({ message: error.message });
  }
};

/** Frise : les dernières actions (sans valeurs saisies trop longues). */
router.get(
  '/constellation/timeline',
  hostOnly,
  coreCall(async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 80, 1), 300);
    const entries = await core.journal({ agent: String(req.query.agent || ''), limit });
    res.set('Cache-Control', 'no-store').json(
      entries.map((e) => ({
        id: e.id,
        at: e.at_ms,
        agent: e.action?.agent,
        app: e.action?.target?.app,
        op: e.action?.op,
        intent: e.action?.intent,
        status: e.status,
        detail: e.detail,
        reversible: Boolean(e.inverse),
        approvedBy: e.action?.approval_id?.startsWith('utilisateur:') ? 'utilisateur' : undefined,
      })),
    );
  }),
);

router.get(
  '/constellation/thumbnail/:id',
  hostOnly,
  coreCall(async (req, res) => {
    const jpeg = await core.thumbnail(String(req.params.id));
    if (!jpeg?.length) return res.sendStatus(404);
    res.set('Cache-Control', 'private, max-age=3600').type('image/jpeg').send(Buffer.from(jpeg));
  }),
);

/** « Revenir à cet instant » : défait, dans l'ordre inverse, tout ce qui a suivi. */
router.post(
  '/constellation/rewind',
  hostOnly,
  coreCall(async (req, res) => {
    const sinceMs = Number(req.body?.sinceMs);
    if (!Number.isSafeInteger(sinceMs) || sinceMs <= 0) return res.status(400).json({ message: 'Instant invalide.' });
    const reply = await core.rewind({ agent: String(req.body?.agent || ''), sinceMs });
    res.json(reply);
  }),
);

router.get(
  '/constellation/permissions',
  hostOnly,
  coreCall(async (req, res) => {
    const list = await core.permissions();
    res.set('Cache-Control', 'no-store').json(
      list.map((p) => ({
        id: p.id,
        agent: p.agent,
        createdMs: p.created_ms,
        reason: p.reason,
        intent: p.action?.intent,
        app: p.action?.target?.app,
        op: p.action?.op,
        external: Boolean(p.action?.external_effect),
      })),
    );
  }),
);

router.post(
  '/constellation/permissions/:id',
  hostOnly,
  coreCall(async (req, res) => {
    const reply = await core.answer(String(req.params.id), req.body?.approve === true);
    res.json({ decision: reply.decision, status: reply.status, reason: reply.reason });
  }),
);

router.get(
  '/constellation/policies',
  hostOnly,
  coreCall(async (req, res) => {
    const reply = await core.listPolicies();
    res.set('Cache-Control', 'no-store').json((reply.policyJson || []).map((p) => JSON.parse(p)));
  }),
);

const SCOPES = new Set(['folder', 'app', 'site', 'operation']);
const LEVELS = new Set(['allow', 'ask', 'deny']);
router.post(
  '/constellation/policies',
  hostOnly,
  coreCall(async (req, res) => {
    const { kind, value, level } = req.body ?? {};
    if (!SCOPES.has(kind) || !LEVELS.has(level) || typeof value !== 'string' || !value.trim() || value.length > 300) {
      return res.status(400).json({ message: 'Règle invalide.' });
    }
    const id = `${kind}-${value}`.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').slice(0, 80);
    const reply = await core.setPolicy({ id, scope: { kind, value: value.trim() }, level });
    res.json((reply.policyJson || []).map((p) => JSON.parse(p)));
  }),
);

router.delete(
  '/constellation/policies/:id',
  hostOnly,
  coreCall(async (req, res) => {
    const reply = await core.removePolicy(String(req.params.id));
    res.json((reply.policyJson || []).map((p) => JSON.parse(p)));
  }),
);

/** Bureaux parallèles : branches, notes du juge, effets simulés ; « Garder celle-ci » et « Abandonner ». */
router.get(
  '/constellation/branches',
  hostOnly,
  coreCall(async (req, res) => {
    const sets = await core.branchSets();
    res.set('Cache-Control', 'no-store').json(
      sets.slice(0, 12).map((s) => ({
        ...s,
        branches: s.branches.map((b) => ({
          ...b,
          simulated: b.simulated.map((a) => ({ intent: a.intent, app: a.target?.app, op: a.op })),
        })),
      })),
    );
  }),
);

router.post(
  '/constellation/branches/:set/merge',
  hostOnly,
  coreCall(async (req, res) => {
    const branch = String(req.body?.branch || '');
    if (!/^b[1-4]$/.test(branch)) return res.status(400).json({ message: 'Branche invalide.' });
    const merged = await core.mergeBranch(String(req.params.set), branch);
    res.json({ status: merged.set.status, permissions: merged.permissions.length });
  }),
);

router.post(
  '/constellation/branches/:set/discard',
  hostOnly,
  coreCall(async (req, res) => {
    const set = await core.discardBranches(String(req.params.set));
    res.json({ status: set.status });
  }),
);

/** Coffre : la valeur d'un secret entre une fois (enregistrement) et ne ressort jamais. */
router.get(
  '/constellation/vault',
  hostOnly,
  coreCall(async (req, res) => res.set('Cache-Control', 'no-store').json(await core.vaultList())),
);

router.post(
  '/constellation/vault',
  hostOnly,
  coreCall(async (req, res) => {
    const { name, secret } = req.body ?? {};
    if (typeof name !== 'string' || typeof secret !== 'string' || !secret || secret.length > 4096) {
      return res.status(400).json({ message: 'Entrée invalide.' });
    }
    res.json(await core.vaultPut(name.trim(), secret));
  }),
);

router.delete(
  '/constellation/vault/:name',
  hostOnly,
  coreCall(async (req, res) => res.json(await core.vaultDelete(String(req.params.name)))),
);

// Orbe vocal : « stop » (arrêt d'urgence), « autoriser » / « refuser » (carte d'accord unique).
const voice = createVoiceControl({
  getCore: () => core,
  onStop: () => takeoverAllActive(),
  publish,
});
if (process.env.NODE_ENV !== 'test') voice.restore();
process.once('exit', () => voice.shutdown());

router.get('/constellation/voice', hostOnly, (req, res) => res.set('Cache-Control', 'no-store').json(voice.state()));
router.post('/constellation/voice', hostOnly, (req, res) => res.json(voice.setListening(req.body?.listen === true)));

// Accès à distance chiffré (mTLS) : désactivé par défaut, appareils appairés un par un et révocables.
const remote = createRemote();
if (process.env.NODE_ENV !== 'test') remote.restore();
process.once('exit', () => remote.stop());

router.get('/remote', hostOnly, (req, res) => res.set('Cache-Control', 'no-store').json(remote.status()));
router.post('/remote', hostOnly, (req, res) => {
  try {
    remote.setEnabled(req.body?.enabled === true);
    res.json(remote.status());
  } catch (error) {
    res.status(500).json({ message: `Accès à distance impossible : ${error.message}` });
  }
});
router.post('/remote/pair', hostOnly, async (req, res) => {
  try {
    // Le code et le QR ne sont montrés qu'ici, une seule fois.
    res.set('Cache-Control', 'no-store').json(await remote.pair(req.body?.name));
  } catch (error) {
    res.status(500).json({ message: `Appairage impossible : ${error.message}` });
  }
});
router.delete('/remote/devices/:id', hostOnly, (req, res) => {
  if (!remote.revoke(String(req.params.id))) return res.status(404).json({ message: 'Appareil inconnu.' });
  res.json(remote.status());
});

/** Ticket d'ouverture du canal en direct (WebSocket) : usage unique, 30 secondes. */
router.post('/constellation/ticket', hostOnly, (req, res) => {
  res.set('Cache-Control', 'no-store').json({ ticket: issueTicket(String(req.user.id)), path: '/api/stella/live' });
});

module.exports = router;
/** Appelé au démarrage du serveur HTTP : canal en direct du tableau de bord. */
module.exports.attachLive = (server) => attachLive(server, () => core);
