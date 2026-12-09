const fs = require('fs');
const path = require('path');

/**
 * STELLA — orchestrateur des missions.
 *
 * Fait avancer en parallèle les étapes de toutes les missions approuvées :
 *  - une étape ne part que lorsque ses dépendances sont réussies, par ordre de priorité ;
 *  - jusqu'à `maxAgents` agents à la fois (200 par défaut), et jamais plus que la limite de la
 *    mission ; la limite se réduit d'elle-même quand l'API sature, puis remonte doucement ;
 *  - budget : une mission qui l'atteint s'arrête et attend une décision de son commanditaire ;
 *  - nouvelles tentatives avec attente croissante (3 essais) pour les pannes passagères ;
 *  - bail d'exécution : après une coupure, les étapes interrompues repartent d'elles-mêmes ;
 *  - chaque livrable est écrit dans le dossier de la mission et enregistré comme preuve ;
 *  - en fin de mission, un bilan est rédigé.
 * Les étapes « bureau » (agir dans un logiciel) sont confiées à Stella et ses agents de bureau.
 */
const MAX_ATTEMPTS = 3;
const slug = (s) =>
  String(s)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50)
    .toLowerCase() || 'etape';

function createOrchestrator({ store, executor, workspace, publish = () => {}, maxAgents = 200, leaseMs = 10 * 60 * 1000, tickMs = 400, logger = console }) {
  const running = new Map(); // id d'étape → { missionId, promise }
  const perMission = new Map(); // missionId → nombre d'étapes en cours
  const finishing = new Set();
  let limit = maxAgents;
  let lastThrottle = 0;
  let timer = null;
  let ticking = false;
  let stopped = true;

  const stats = { started: 0, succeeded: 0, failed: 0, retried: 0, throttled: 0, peak: 0 };

  function adjustLimit() {
    // Remontée progressive : +5 % toutes les 10 s sans saturation.
    if (limit < maxAgents && Date.now() - lastThrottle > 10_000) {
      limit = Math.min(maxAgents, limit + Math.max(1, Math.ceil(maxAgents * 0.05)));
      lastThrottle = Date.now();
    }
  }

  function throttle() {
    stats.throttled++;
    limit = Math.max(4, Math.floor(limit * 0.7));
    lastThrottle = Date.now();
  }

  async function writeDeliverable(mission, step, result) {
    if (!workspace) return null;
    const dir = path.join(workspace, `mission-${mission.id}`);
    await fs.promises.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${String(step.position).padStart(4, '0')}-${slug(step.title)}.md`);
    await fs.promises.writeFile(file, `# ${step.title}\n\n${result}\n`, 'utf8');
    return file;
  }

  async function execute(mission, step) {
    try {
      if (step.kind === 'bureau') {
        // Agir dans un logiciel : confié à Stella (agents de bureau, Constellation).
        await store.finishStep(step, { status: 'bloquee', error: 'Étape sur le bureau : à confier à Stella (agents de bureau, Constellation).' });
        await store.event(mission.id, 'etape_bureau', step.title, step.id);
        publish(mission, { step: step.id, status: 'bloquee', title: step.title });
        return;
      }
      const inputs = await store.stepResults(mission.id, step.dependsOn);
      const out = await executor.run({ mission, step, inputs });
      const file = await writeDeliverable(mission, step, out.result);
      if (file) await store.addEvidence(step.id, 'fichier', `Livrable de l'étape ${step.position}`, file);
      await store.finishStep(step, { status: 'reussie', result: out.result, summary: out.result.slice(0, 280), usage: out.usage, costEur: out.costEur });
      stats.succeeded++;
      publish(mission, { step: step.id, status: 'reussie', title: step.title, costEur: out.costEur, model: out.model });
    } catch (error) {
      if (error.throttle) throttle();
      if (error.retryable && step.attempts < MAX_ATTEMPTS) {
        stats.retried++;
        const wait = 2000 * 2 ** (step.attempts - 1) + Math.floor(Math.random() * 1000);
        await store.finishStep(step, { status: 'planifiee', error: error.message, retryAt: new Date(Date.now() + wait) }).catch(() => undefined);
      } else {
        stats.failed++;
        await store.finishStep(step, { status: 'echouee', error: error.message }).catch(() => undefined);
        await store.event(mission.id, 'etape_echouee', `${step.title} : ${error.message}`, step.id).catch(() => undefined);
        publish(mission, { step: step.id, status: 'echouee', title: step.title, error: error.message });
      }
    } finally {
      running.delete(step.id);
      perMission.set(mission.id, (perMission.get(mission.id) ?? 1) - 1);
      maybeFinish(mission.id).catch((e) => logger.warn?.(`[missions] fin de mission ${mission.id} : ${e.message}`));
    }
  }

  /** Mission terminée quand plus rien n'est à faire : bilan, puis statut final. */
  async function maybeFinish(missionId) {
    if ((perMission.get(missionId) ?? 0) > 0 || finishing.has(missionId)) return;
    const mission = await store.getMission(missionId);
    if (!mission || mission.status !== 'en_cours') return;
    const c = { ...mission.counts };
    if ((c.en_cours ?? 0) > 0) return;
    finishing.add(missionId);
    try {
      // Ce qui ne pourra jamais partir est bloqué (avec son motif) : la mission ne reste pas suspendue.
      if ((c.planifiee ?? 0) > 0) {
        await store.blockDependents(missionId);
        const again = (await store.getMission(missionId)).counts;
        if ((again.planifiee ?? 0) + (again.en_cours ?? 0) > 0) return; // nouvelles tentatives en attente
        Object.assign(c, again);
      }
      if ((c.echouee ?? 0) > 0 || (c.bloquee ?? 0) > 0) {
        const status = (c.echouee ?? 0) > 0 ? 'echouee' : 'bloquee';
        await store.setMission(missionId, { status });
        await store.event(missionId, status, `${c.reussie ?? 0} réussies, ${c.echouee ?? 0} en échec, ${c.bloquee ?? 0} à confier au bureau`);
        publish(mission, { mission: status });
        return;
      }
      const done = await store.listSteps(missionId, { status: 'reussie', limit: 5000 });
      let report = `${done.length} étapes réussies.`;
      try {
        const r = await executor.report({ mission, results: done });
        report = r.report;
        if (r.costEur) await store.addSpend(missionId, r.costEur);
      } catch (error) {
        report += ` (bilan automatique indisponible : ${error.message})`;
      }
      await store.setMission(missionId, { status: 'reussie', report });
      await store.event(missionId, 'reussie', `${done.length} étapes`);
      publish(mission, { mission: 'reussie' });
    } finally {
      finishing.delete(missionId);
    }
  }

  async function tick() {
    if (ticking || stopped) return;
    ticking = true;
    try {
      adjustLimit();
      const missions = await store.activeMissions();
      for (const mission of missions) {
        if (mission.spentEur >= mission.budgetEur) {
          await store.setMission(mission.id, { status: 'bloquee' });
          await store.event(mission.id, 'budget', `Budget atteint : ${mission.spentEur.toFixed(2)} € sur ${mission.budgetEur} €`);
          publish(mission, { mission: 'bloquee', reason: 'budget' });
          continue;
        }
        const local = perMission.get(mission.id) ?? 0;
        const room = Math.min(mission.maxAgents - local, limit - running.size);
        if (room <= 0) continue;
        const steps = await store.claim(mission.id, room, leaseMs);
        for (const step of steps) {
          perMission.set(mission.id, (perMission.get(mission.id) ?? 0) + 1);
          stats.started++;
          running.set(step.id, { missionId: mission.id, promise: execute(mission, step) });
        }
        stats.peak = Math.max(stats.peak, running.size);
        if (!steps.length && local === 0) await maybeFinish(mission.id);
      }
    } catch (error) {
      logger.warn?.(`[missions] orchestrateur : ${error.message}`);
    } finally {
      ticking = false;
    }
  }

  return {
    stats,
    get running() {
      return running.size;
    },
    get limit() {
      return limit;
    },
    async start() {
      await store.init();
      const recovered = await store.recoverLeases();
      if (recovered) logger.info?.(`[missions] ${recovered} étape(s) reprise(s) après une coupure`);
      stopped = false;
      timer = setInterval(tick, tickMs);
      timer.unref?.();
      tick();
    },
    /** Arrêt propre : plus de nouvelles étapes ; celles en cours se terminent. */
    async stop() {
      stopped = true;
      clearInterval(timer);
      await Promise.allSettled([...running.values()].map((r) => r.promise));
    },
    /** Tests : arrêt brutal (les étapes en cours restent avec leur bail, comme après une coupure). */
    halt() {
      stopped = true;
      clearInterval(timer);
    },
    tick,
  };
}

/** Transforme le plan du modèle en étapes : « pour_chaque » démultiplie, les dépendances suivent. */
function expandPlan(plan, maxSteps = 5000) {
  const positionsOf = [];
  const steps = [];
  let position = 0;
  plan.etapes.forEach((e, index) => {
    const items = e.pour_chaque?.length ? e.pour_chaque : [null];
    positionsOf[index] = [];
    for (const item of items) {
      if (steps.length >= maxSteps) break;
      positionsOf[index].push(position);
      steps.push({
        position,
        planIndex: index,
        title: item == null ? e.titre : `${e.titre} — ${item}`,
        instructions: item == null ? e.consignes : `${e.consignes}\n\nÉlément traité : ${item}`,
        kind: e.type === 'bureau' ? 'bureau' : 'reflexion',
        tier: e.niveau === 'standard' ? 'standard' : 'rapide',
        priority: e.priorite ?? 0,
        dependsOnPlan: (e.depend_de ?? []).filter((d) => Number.isInteger(d) && d >= 0 && d < index),
      });
      position++;
    }
  });
  for (const s of steps) {
    s.dependsOn = [...new Set(s.dependsOnPlan.flatMap((d) => positionsOf[d] ?? []))];
    delete s.dependsOnPlan;
    delete s.planIndex;
  }
  return steps;
}

module.exports = { createOrchestrator, expandPlan, MAX_ATTEMPTS };
