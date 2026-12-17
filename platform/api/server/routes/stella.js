const path = require('path');
const express = require('express');
const { logger } = require('@librechat/data-schemas');
const {
  getControlState,
  setControlAccess,
  takeoverAllActive,
  applyControlCommand,
  setFileSnapshotter,
  setProtectedFolders,
  setActivityReporter,
} = require('@librechat/api');
const { createActivityReporter } = require('~/server/services/stellaActivity');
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
      if (event.kind === 'hotkey') {
        let key = '';
        try {
          key = JSON.parse(event.json || '{}').key;
        } catch {
          key = '';
        }
        if (key === 'approve' || key === 'refuse') relayValidation(key === 'approve', 'clavier').catch(() => undefined);
      }
    })
    .catch(() => setTimeout(followCore, 5000).unref());
}
followCore();

// Fichiers modifiés par les agents : sauvegarde chiffrée dans stella-core avant écriture.
if (core && process.env.NODE_ENV !== 'test') {
  setFileSnapshotter((file, agent, intent) => core.snapshotFile(file, { agent, intent }));

  // Constellation voit tout ce que font les agents, quel que soit l'outil, et les fenêtres qu'ils ouvrent.
  setActivityReporter(createActivityReporter(core));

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

/**
 * Validations sans souris : Ctrl+Alt+Entrée / Ctrl+Alt+Retour arrière (captées par stella-core,
 * même quand STELLA n'est pas au premier plan) et « autoriser » / « refuser » à la voix.
 * L'interface ouverte répond à la validation affichée (approbation d'outil ou carte d'accord) ;
 * sans interface ouverte, la carte d'accord de l'arbitre est traitée s'il n'y en a qu'une.
 * Échap seul ne stoppe plus Stella : c'est une touche de tous les jours. L'arrêt d'urgence reste
 * Ctrl+Alt+Échap, la souris secouée et « stop ».
 */
async function relayValidation(approve, source) {
  const sent = publish('validation', { approve, source }, (viewer) => viewer.admin);
  if (sent > 0) return { relayed: true };
  if (!core) return { ignored: 'arbitre indisponible' };
  const pending = await core.permissions().catch(() => []);
  if (pending.length !== 1) {
    return { ignored: pending.length ? 'plusieurs demandes : choisissez à l’écran' : 'aucune validation en attente' };
  }
  await core.answer(pending[0].id, approve).catch((error) => logger.warn(`[STELLA] validation ${source} : ${error.message}`));
  return { answered: pending[0].id };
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

/**
 * Droits. Chaque utilisateur pilote SES agents (nommés « stella@<identifiant> ») : il voit leurs
 * fenêtres, leur frise, leurs demandes d'accord, leurs branches et son propre coffre.
 * Restent réservés à l'administrateur ce qui engage tout le poste : l'écran complet du PC, le micro
 * (écoute de l'orbe), l'accès à distance et l'assouplissement des règles. L'administrateur voit
 * aussi tous les agents, pour superviser le poste.
 */
const isAdmin = (req) => req.user?.role === 'ADMIN';

function hostOnly(req, res, next) {
  if (!isAdmin(req)) {
    return res.status(403).json({ message: "Réservé à l'administrateur de ce poste." });
  }
  next();
}

/** Propriétaire d'un agent : « stella@<id> » ou « stella@<id>-b2 » (branche). */
function ownerOf(agent) {
  const name = String(agent || '');
  const at = name.lastIndexOf('@');
  return at < 0 ? null : name.slice(at + 1).replace(/-b[1-4]$/, '');
}
const ownsAgent = (user, agent) => user?.role === 'ADMIN' || (ownerOf(agent) != null && ownerOf(agent) === String(user?.id));
const ownedAgents = async (req) => (await core.agents()).filter((a) => ownsAgent(req.user, a.agent));
const ownsWindow = async (req, window) => (await ownedAgents(req)).some((a) => a.windows.some((w) => w.window === window));

/**
 * Mode direct : l'administrateur du poste donne la main à Stella, qui pilote le vrai curseur et le
 * clavier sur l'écran, à vitesse machine. Le moindre geste de l'utilisateur la lui reprend ; aussi
 * accessible par Ctrl+Alt+D, capté par stella-core.
 */
/**
 * Modèle principal de STELLA (son « cerveau ») pour l'utilisateur connecté : le modèle choisi
 * devient directement le cœur du raisonnement de l'agent STELLA, avec tous ses outils.
 */
async function brainState(req) {
  const { getModelsConfig } = require('~/server/controllers/ModelController');
  const { getBrain, brainOptions, stellaAgentIds, chainFor, healthOf } = require('~/server/services/stellaBrain');
  const db = require('~/models');
  const modelsConfig = await getModelsConfig(req);
  const [agentId] = [...stellaAgentIds(req.config)];
  const agent = agentId ? await db.getAgent({ id: agentId }).catch(() => null) : null;
  const current = await getBrain(req.user.id);
  const defaut = agent ? { endpoint: agent.provider, model: agent.model } : null;
  return {
    current,
    defaut,
    options: brainOptions(modelsConfig),
    // Modèle réellement en service (relève comprise) et modèles mis de côté.
    ...healthOf(chainFor(current, defaut)),
  };
}

/** Agents métiers : catalogue pour la page Agents (tous les utilisateurs). */
router.get('/agents-metiers', (req, res) => {
  try {
    res.json(require('~/server/services/stellaAgents').publicCatalogue());
  } catch (error) {
    logger.error('[STELLA] catalogue des agents métiers illisible', error);
    res.status(500).json({ error: 'Catalogue des agents indisponible.' });
  }
});

/**
 * Ouvre un logiciel de travail d'un agent métier sur ce PC. Seuls les logiciels déclarés dans le
 * catalogue pour cet agent peuvent être lancés ; réservé à l'administrateur du poste.
 */
router.post('/agents-metiers/:slug/ouvrir', hostOnly, (req, res) => {
  const entry = require('~/server/services/stellaAgents').findEntry(String(req.params.slug));
  const logiciel = entry?.logiciels?.find((l) => l.ouvrir === req.body?.ouvrir);
  if (!entry || !logiciel) {
    return res.status(404).json({ error: 'Logiciel inconnu pour cet agent.' });
  }
  try {
    const { spawn } = require('child_process');
    const child = spawn('cmd.exe', ['/d', '/c', 'start', '""', logiciel.ouvrir], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', (error) => logger.warn(`[STELLA] ${logiciel.nom} non ouvert : ${error.message}`));
    child.unref();
    logger.info(`[STELLA] ${entry.nom} : ${logiciel.nom} ouvert par ${req.user.id}`);
    res.json({ ouvert: logiciel.nom });
  } catch (error) {
    res.status(500).json({ error: `${logiciel.nom} n'a pas pu être ouvert : ${error.message}` });
  }
});

router.get('/brain', async (req, res) => {
  try {
    res.json(await brainState(req));
  } catch (error) {
    logger.error('[STELLA] modèle principal illisible', error);
    res.status(500).json({ error: 'Modèle principal indisponible.' });
  }
});

router.put('/brain', async (req, res) => {
  try {
    const { setBrain, MAX_FALLBACKS } = require('~/server/services/stellaBrain');
    const { endpoint, model, fallbacks = [], rapide = null } = req.body ?? {};
    if (endpoint == null && model == null) {
      await setBrain(req.user.id, null);
      return res.json(await brainState(req));
    }
    if (typeof endpoint !== 'string' || typeof model !== 'string' || !endpoint || !model || model.length > 200) {
      return res.status(400).json({ error: 'Fournisseur et modèle attendus.' });
    }
    if (!Array.isArray(fallbacks) || fallbacks.length > MAX_FALLBACKS) {
      return res.status(400).json({ error: `Au plus ${MAX_FALLBACKS} modèles de relève.` });
    }
    const state = await brainState(req);
    const offered = (b) => state.options.find((o) => o.endpoint === b?.endpoint)?.models.includes(b?.model);
    const missing = [{ endpoint, model }, ...fallbacks, ...(rapide ? [rapide] : [])].find((b) => typeof b?.endpoint !== 'string' || typeof b?.model !== 'string' || !offered(b));
    if (missing) {
      return res.status(400).json({ error: `Modèle non disponible : ${missing?.endpoint} / ${missing?.model}.` });
    }
    const clean = fallbacks.map((b) => ({ endpoint: b.endpoint, model: b.model }));
    await setBrain(req.user.id, { endpoint, model, fallbacks: clean, rapide: rapide ? { endpoint: rapide.endpoint, model: rapide.model } : null });
    logger.info(`[STELLA] modèle principal de ${req.user.id} : ${endpoint} / ${model}${clean.length ? ` (relève : ${clean.map((b) => b.model).join(', ')})` : ''}`);
    res.json(await brainState(req));
  } catch (error) {
    logger.error('[STELLA] modèle principal non enregistré', error);
    res.status(500).json({ error: 'Modèle principal non enregistré.' });
  }
});

router.get('/control/direct', async (req, res) => {
  if (!core) return res.json({ available: false, direct: false });
  try {
    const state = await core.getState();
    res.set('Cache-Control', 'no-store').json({ available: true, direct: Boolean(state.direct), until: Number(state.directUntilMs) || null, canToggle: isAdmin(req) });
  } catch (error) {
    coreError(res, error);
  }
});

router.post('/control/direct', hostOnly, async (req, res) => {
  if (!core) return res.status(503).json({ message: 'Arbitre stella-core indisponible.' });
  try {
    const minutes = Math.min(Math.max(Number(req.body?.minutes) || 30, 1), 120);
    const state = await core.setDirect(req.body?.enabled === true, minutes);
    res.json({ available: true, direct: Boolean(state.direct), until: Number(state.directUntilMs) || null, canToggle: true });
  } catch (error) {
    coreError(res, error);
  }
});

/**
 * Vue en direct du Mode contrôle : la fenêtre sur laquelle votre agent travaille (la plus récente),
 * même sur un écran invisible. Jamais l'écran entier quand il ne montrerait que STELLA elle-même
 * (effet miroir) : sans fenêtre d'agent, l'interface affiche l'activité.
 */
const lastFrames = new Map(); // fenêtre → dernière image (les captures inchangées n'en renvoient pas)
router.get('/control/screen', async (req, res) => {
  const width = Math.min(Math.max(Number(req.query.width) || 1280, 320), 1920);
  if (!core) return res.status(503).json({ message: "La vue en direct demande l'arbitre stella-core." });
  try {
    const agents = (await ownedAgents(req)).filter((a) => a.windows.length).sort((a, b) => b.at_ms - a.at_ms);
    for (const agent of agents) {
      for (const w of agent.windows) {
        let frame;
        try {
          frame = await core.capture(w.window, width);
        } catch {
          continue; // fenêtre fermée
        }
        if (frame.changed && frame.jpeg?.length) {
          lastFrames.set(w.window, { image: `data:image/jpeg;base64,${Buffer.from(frame.jpeg).toString('base64')}`, width: frame.width, height: frame.height });
          if (lastFrames.size > 64) lastFrames.delete(lastFrames.keys().next().value);
        }
        const last = lastFrames.get(w.window);
        if (!last) continue;
        return res.set('Cache-Control', 'no-store').json({
          ...last,
          screenWidth: last.width || width,
          screenHeight: last.height || Math.round((width * 9) / 16),
          cursor: { x: -1, y: -1 },
          source: 'agent',
          agent: agent.agent,
          title: w.title,
          app: w.app,
          invisible: w.screen !== 'real',
          intent: agent.intent,
        });
      }
    }
    res.set('Cache-Control', 'no-store').json({ source: 'none' });
  } catch (error) {
    coreError(res, error);
  }
});

// ── Constellation : mur d'écrans (agents, captures, écrans invisibles, téléportation) ──
const coreError = (res, error) =>
  res.status(503).json({ message: `Arbitre stella-core indisponible : ${error.message}` });
const notYours = (res) => res.status(404).json({ message: 'Introuvable parmi vos agents.' });

router.get('/constellation/agents', async (req, res) => {
  if (!core) return res.json({ available: false, agents: [], screens: [] });
  try {
    const [agents, screens] = await Promise.all([ownedAgents(req), core.screens()]);
    res.set('Cache-Control', 'no-store').json({ available: true, agents, screens, admin: isAdmin(req) });
  } catch (error) {
    coreError(res, error);
  }
});

router.get('/constellation/frame/:window', async (req, res) => {
  if (!core) return res.sendStatus(503);
  const window = Number(req.params.window);
  const width = Math.min(Math.max(Number(req.query.w) || 480, 160), 1920);
  if (!Number.isSafeInteger(window) || window <= 0) return res.status(400).json({ message: 'Fenêtre invalide.' });
  try {
    if (!(await ownsWindow(req, window))) return notYours(res);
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
router.post('/constellation/window/:window', async (req, res) => {
  if (!core) return res.sendStatus(503);
  const window = Number(req.params.window);
  const target = String(req.body?.screen || 'real');
  if (!Number.isSafeInteger(window) || window <= 0) return res.status(400).json({ message: 'Fenêtre invalide.' });
  try {
    if (!(await ownsWindow(req, window))) return notYours(res);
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

/** Entrées du journal des agents de l'utilisateur (on lit large, puis on filtre). */
async function ownJournal(req, { agent = '', limit = 80 } = {}) {
  if (agent && !ownsAgent(req.user, agent)) return [];
  const entries = await core.journal({ agent, limit: isAdmin(req) || agent ? limit : Math.min(limit * 5, 1000) });
  return entries.filter((e) => ownsAgent(req.user, e.action?.agent)).slice(0, limit);
}

/** Frise : les dernières actions (sans valeurs saisies). */
router.get(
  '/constellation/timeline',
  coreCall(async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 80, 1), 300);
    const entries = await ownJournal(req, { agent: String(req.query.agent || ''), limit });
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
  coreCall(async (req, res) => {
    const id = String(req.params.id);
    if (!isAdmin(req) && !(await ownJournal(req, { limit: 300 })).some((e) => e.id === id)) return notYours(res);
    const jpeg = await core.thumbnail(id);
    if (!jpeg?.length) return res.sendStatus(404);
    res.set('Cache-Control', 'private, max-age=3600').type('image/jpeg').send(Buffer.from(jpeg));
  }),
);

/** « Revenir à cet instant » : défait, dans l'ordre inverse, ce qui a suivi (vos agents seulement). */
router.post(
  '/constellation/rewind',
  coreCall(async (req, res) => {
    const sinceMs = Number(req.body?.sinceMs);
    const agent = String(req.body?.agent || '');
    if (!Number.isSafeInteger(sinceMs) || sinceMs <= 0) return res.status(400).json({ message: 'Instant invalide.' });
    if (agent && !ownsAgent(req.user, agent)) return notYours(res);
    if (agent || isAdmin(req)) return res.json(await core.rewind({ agent, sinceMs }));
    // Sans agent précisé : chacun des agents de l'utilisateur ayant agi depuis cet instant.
    const agents = [...new Set((await ownJournal(req, { limit: 300 })).filter((e) => e.at_ms >= sinceMs).map((e) => e.action.agent))];
    const total = { rewound: 0, irreversibleIds: [], failures: [] };
    for (const name of agents) {
      const r = await core.rewind({ agent: name, sinceMs });
      total.rewound += r.rewound || 0;
      total.irreversibleIds.push(...(r.irreversibleIds || []));
      total.failures.push(...(r.failures || []));
    }
    res.json(total);
  }),
);

const ownPermissions = async (req) => (await core.permissions()).filter((p) => ownsAgent(req.user, p.agent));

router.get(
  '/constellation/permissions',
  coreCall(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(
      (await ownPermissions(req)).map((p) => ({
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
  coreCall(async (req, res) => {
    const id = String(req.params.id);
    // On ne répond qu'aux demandes de ses propres agents.
    if (!(await ownPermissions(req)).some((p) => p.id === id)) return notYours(res);
    const reply = await core.answer(id, req.body?.approve === true);
    res.json({ decision: reply.decision, status: reply.status, reason: reply.reason });
  }),
);

router.get(
  '/constellation/policies',
  coreCall(async (req, res) => {
    const reply = await core.listPolicies();
    res.set('Cache-Control', 'no-store').json((reply.policyJson || []).map((p) => JSON.parse(p)));
  }),
);

const SCOPES = new Set(['folder', 'app', 'site', 'operation']);
const LEVELS = new Set(['allow', 'ask', 'deny']);
/** Tout le monde peut rendre le poste plus prudent ; seul l'administrateur peut l'assouplir. */
router.post(
  '/constellation/policies',
  coreCall(async (req, res) => {
    const { kind, value, level } = req.body ?? {};
    if (!SCOPES.has(kind) || !LEVELS.has(level) || typeof value !== 'string' || !value.trim() || value.length > 300) {
      return res.status(400).json({ message: 'Règle invalide.' });
    }
    if (level === 'allow' && !isAdmin(req)) {
      return res.status(403).json({ message: "Autoriser sans demander est réservé à l'administrateur de ce poste." });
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
const ownSet = async (req, id) => (await core.branchSets()).find((s) => s.id === id && ownsAgent(req.user, s.agent));

router.get(
  '/constellation/branches',
  coreCall(async (req, res) => {
    const sets = (await core.branchSets()).filter((s) => ownsAgent(req.user, s.agent));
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
  coreCall(async (req, res) => {
    const branch = String(req.body?.branch || '');
    if (!/^b[1-4]$/.test(branch)) return res.status(400).json({ message: 'Branche invalide.' });
    if (!(await ownSet(req, String(req.params.set)))) return notYours(res);
    const merged = await core.mergeBranch(String(req.params.set), branch);
    res.json({ status: merged.set.status, permissions: merged.permissions.length });
  }),
);

router.post(
  '/constellation/branches/:set/discard',
  coreCall(async (req, res) => {
    if (!(await ownSet(req, String(req.params.set)))) return notYours(res);
    const set = await core.discardBranches(String(req.params.set));
    res.json({ status: set.status });
  }),
);

/**
 * Coffre : chaque utilisateur a le sien (entrées préfixées par son identifiant). La valeur d'un
 * secret entre une fois (enregistrement) et ne ressort jamais.
 */
const vaultPrefix = (req) => `${req.user.id}.`;
const ownVault = (req, names) => names.filter((n) => n.startsWith(vaultPrefix(req))).map((n) => n.slice(vaultPrefix(req).length));

router.get(
  '/constellation/vault',
  coreCall(async (req, res) => res.set('Cache-Control', 'no-store').json(ownVault(req, await core.vaultList()))),
);

router.post(
  '/constellation/vault',
  coreCall(async (req, res) => {
    const { name, secret } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || typeof secret !== 'string' || !secret || secret.length > 4096) {
      return res.status(400).json({ message: 'Entrée invalide.' });
    }
    res.json(ownVault(req, await core.vaultPut(`${vaultPrefix(req)}${name.trim()}`, secret)));
  }),
);

router.delete(
  '/constellation/vault/:name',
  coreCall(async (req, res) => res.json(ownVault(req, await core.vaultDelete(`${vaultPrefix(req)}${String(req.params.name)}`)))),
);

// Orbe vocal : « stop » (arrêt d'urgence), « autoriser » / « refuser » (carte d'accord unique).
// Le micro est celui du PC : seul l'administrateur l'active ; tout le monde voit son état.
const voice = createVoiceControl({
  getCore: () => core,
  onStop: () => takeoverAllActive(),
  publish,
  onValidate: relayValidation,
});
if (process.env.NODE_ENV !== 'test') voice.restore();
process.once('exit', () => voice.shutdown());

router.get('/constellation/voice', (req, res) => res.set('Cache-Control', 'no-store').json({ ...voice.state(), canToggle: isAdmin(req) }));
router.post('/constellation/voice', hostOnly, (req, res) => res.json({ ...voice.setListening(req.body?.listen === true), canToggle: true }));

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

// ── Missions orchestrées : plan structuré, validation globale, centaines d'agents en parallèle ──
const { createMissionService, DEFAULT_MAX_AGENTS } = require('~/server/services/missions');
const missions = createMissionService({ publish });
if (process.env.NODE_ENV !== 'test') missions.start();
process.once('exit', () => missions.orchestrator.halt());

/** La mission de l'utilisateur (ou n'importe laquelle pour l'administrateur), sinon 404. */
async function ownMission(req, res) {
  const mission = await missions.store.getMission(String(req.params.id));
  if (!mission || (!isAdmin(req) && mission.owner !== String(req.user.id))) {
    res.status(404).json({ message: 'Mission introuvable.' });
    return null;
  }
  return mission;
}

const missionCall = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    logger.warn(`[missions] ${error.message}`);
    res.status(error.retryable === false ? 400 : 500).json({ message: error.message });
  }
};

router.get(
  '/missions',
  missionCall(async (req, res) => {
    const list = await missions.store.listMissions(isAdmin(req) ? null : String(req.user.id));
    res.set('Cache-Control', 'no-store').json({
      missions: list,
      orchestrator: { running: missions.orchestrator.running, limit: missions.orchestrator.limit, maxAgents: DEFAULT_MAX_AGENTS },
    });
  }),
);

/** Planifier : Claude Opus 5.5 propose un plan structuré ; rien ne s'exécute avant votre validation. */
router.post(
  '/missions',
  missionCall(async (req, res) => {
    const { objective, criteria, budgetEur, maxAgents } = req.body ?? {};
    if (typeof objective !== 'string' || objective.trim().length < 5 || objective.length > 4000) {
      return res.status(400).json({ message: 'Décrivez l’objectif de la mission (5 à 4 000 caractères).' });
    }
    const mission = await missions.plan({
      owner: String(req.user.id),
      objective: objective.trim(),
      criteria: Array.isArray(criteria) ? criteria.map(String).filter(Boolean).slice(0, 20) : [],
      budgetEur: Math.min(Math.max(Number(budgetEur) || 5, 0.1), 10000),
      maxAgents: Math.min(Math.max(Number(maxAgents) || DEFAULT_MAX_AGENTS, 1), 5000),
    });
    res.status(201).json(mission);
  }),
);

router.get(
  '/missions/:id',
  missionCall(async (req, res) => {
    const mission = await ownMission(req, res);
    if (!mission) return;
    const status = req.query.status ? String(req.query.status) : undefined;
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const [steps, events] = await Promise.all([
      missions.store.listSteps(mission.id, { status, offset, limit: 200 }),
      missions.store.events(mission.id, 40),
    ]);
    res.set('Cache-Control', 'no-store').json({ mission, steps: steps.map(({ result, ...s }) => ({ ...s, hasResult: Boolean(result) })), events });
  }),
);

router.get(
  '/missions/:id/steps/:stepId',
  missionCall(async (req, res) => {
    const mission = await ownMission(req, res);
    if (!mission) return;
    const step = (await missions.store.listSteps(mission.id, { limit: 5000 })).find((s) => s.id === String(req.params.stepId));
    if (!step) return res.status(404).json({ message: 'Étape introuvable.' });
    res.set('Cache-Control', 'no-store').json(step);
  }),
);

/** Validation globale de la mission : une fois, avec son périmètre, son budget et son nombre d'agents. */
router.post(
  '/missions/:id/approve',
  missionCall(async (req, res) => {
    const mission = await ownMission(req, res);
    if (!mission) return;
    if (mission.status !== 'planifiee') return res.status(409).json({ message: 'Cette mission est déjà validée ou terminée.' });
    const { scope, budgetEur, maxAgents } = req.body ?? {};
    res.json(
      await missions.approve(mission.id, req.user, {
        scope: scope && typeof scope === 'object' ? scope : {},
        budgetEur: Number(budgetEur),
        maxAgents: Number.parseInt(maxAgents, 10),
      }),
    );
  }),
);

const MISSION_COMMANDS = {
  pause: { from: ['en_cours'], to: 'en_pause', detail: 'Mise en pause' },
  resume: { from: ['en_pause', 'bloquee'], to: 'en_cours', detail: 'Reprise' },
  cancel: { from: ['planifiee', 'en_cours', 'en_pause', 'bloquee'], to: 'annulee', detail: 'Annulée' },
};
router.post(
  '/missions/:id/:command',
  missionCall(async (req, res) => {
    const command = Object.hasOwn(MISSION_COMMANDS, req.params.command) ? MISSION_COMMANDS[req.params.command] : null;
    if (!command) return res.status(404).json({ message: 'Commande inconnue.' });
    const mission = await ownMission(req, res);
    if (!mission) return;
    if (!command.from.includes(mission.status)) return res.status(409).json({ message: `Impossible depuis l’état « ${mission.status} ».` });
    // Reprise après le budget : le commanditaire peut l'augmenter en même temps.
    const budgetEur = Number(req.body?.budgetEur);
    if (req.params.command === 'resume' && Number.isFinite(budgetEur) && budgetEur > mission.budgetEur) {
      await missions.store.setMission(mission.id, { budgetEur });
    }
    res.json(await missions.setStatus(mission.id, command.to, command.detail));
  }),
);

/** Ticket d'ouverture du canal en direct (WebSocket) : usage unique, 30 secondes. */
router.post('/constellation/ticket', (req, res) => {
  res.set('Cache-Control', 'no-store').json({ ticket: issueTicket(String(req.user.id), isAdmin(req)), path: '/api/stella/live' });
});

module.exports = router;
/** Appelé au démarrage du serveur HTTP : canal en direct du tableau de bord, filtré par utilisateur. */
module.exports.attachLive = (server) =>
  attachLive(server, () => core, {
    // Événements : ceux de ses agents ; les événements du poste (arrêt d'urgence, règles) pour tous.
    canSee: (viewer, event) => {
      const agent = event.data?.agent;
      return agent == null || ownsAgent({ id: viewer.userId, role: viewer.admin ? 'ADMIN' : 'USER' }, agent);
    },
    canWatch: async (viewer, window) =>
      (await core.agents()).some((a) => ownsAgent({ id: viewer.userId, role: viewer.admin ? 'ADMIN' : 'USER' }, a.agent) && a.windows.some((w) => w.window === window)),
  });
