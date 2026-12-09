/**
 * STELLA — stockage des missions orchestrées (PostgreSQL), sur les tables du moteur de missions
 * (mission-engine) étendues : propriétaire, budget, nombre d'agents, périmètre approuvé, et pour
 * chaque étape son résultat, son coût, son bail d'exécution (reprise après coupure).
 *
 * Une implémentation en mémoire, de même interface, sert aux tests (milliers d'agents simulés).
 */

const DDL = `
CREATE TABLE IF NOT EXISTS missions (
  id bigserial PRIMARY KEY,
  objective text NOT NULL CHECK (char_length(objective) BETWEEN 1 AND 4000),
  success_criteria jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'planifiee',
  report text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mission_steps (
  id bigserial PRIMARY KEY,
  mission_id bigint NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  position integer NOT NULL,
  title text NOT NULL,
  instructions text NOT NULL DEFAULT '',
  agent text,
  depends_on integer[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'planifiee',
  attempts integer NOT NULL DEFAULT 0,
  summary text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (mission_id, position)
);
CREATE TABLE IF NOT EXISTS mission_evidence (
  id bigserial PRIMARY KEY,
  step_id bigint NOT NULL REFERENCES mission_steps(id) ON DELETE CASCADE,
  type text NOT NULL,
  description text NOT NULL,
  content text NOT NULL DEFAULT '',
  verified boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mission_events (
  id bigserial PRIMARY KEY,
  mission_id bigint NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  step_id bigint,
  kind text NOT NULL,
  detail text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE missions ADD COLUMN IF NOT EXISTS owner text;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS orchestrated boolean NOT NULL DEFAULT false;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS budget_eur numeric NOT NULL DEFAULT 5;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS spent_eur numeric NOT NULL DEFAULT 0;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS max_agents integer NOT NULL DEFAULT 200;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS scope jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS approved_at timestamptz;
ALTER TABLE missions ADD COLUMN IF NOT EXISTS approved_by text;
ALTER TABLE mission_steps ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'reflexion';
ALTER TABLE mission_steps ADD COLUMN IF NOT EXISTS priority integer NOT NULL DEFAULT 0;
ALTER TABLE mission_steps ADD COLUMN IF NOT EXISTS tier text NOT NULL DEFAULT 'rapide';
ALTER TABLE mission_steps ADD COLUMN IF NOT EXISTS result text;
ALTER TABLE mission_steps ADD COLUMN IF NOT EXISTS tokens_in bigint NOT NULL DEFAULT 0;
ALTER TABLE mission_steps ADD COLUMN IF NOT EXISTS tokens_out bigint NOT NULL DEFAULT 0;
ALTER TABLE mission_steps ADD COLUMN IF NOT EXISTS cost_eur numeric NOT NULL DEFAULT 0;
ALTER TABLE mission_steps ADD COLUMN IF NOT EXISTS started_at timestamptz;
ALTER TABLE mission_steps ADD COLUMN IF NOT EXISTS finished_at timestamptz;
ALTER TABLE mission_steps ADD COLUMN IF NOT EXISTS lease_until timestamptz;
ALTER TABLE mission_steps ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;
ALTER TABLE mission_steps ADD COLUMN IF NOT EXISTS error text;
CREATE INDEX IF NOT EXISTS mission_steps_mission ON mission_steps (mission_id, position);
CREATE INDEX IF NOT EXISTS mission_steps_state ON mission_steps (mission_id, status);
CREATE INDEX IF NOT EXISTS mission_events_mission ON mission_events (mission_id, id);
CREATE INDEX IF NOT EXISTS missions_owner ON missions (owner, created_at DESC);
`;

const num = (v) => Number(v ?? 0);

function mapMission(r, counts = {}) {
  return {
    id: String(r.id),
    owner: r.owner,
    objective: r.objective,
    criteria: r.success_criteria ?? [],
    status: r.status,
    report: r.report,
    orchestrated: r.orchestrated,
    budgetEur: num(r.budget_eur),
    spentEur: num(r.spent_eur),
    maxAgents: r.max_agents,
    scope: r.scope ?? {},
    approvedAt: r.approved_at,
    approvedBy: r.approved_by,
    createdAt: r.created_at,
    counts,
  };
}

function mapStep(r) {
  return {
    id: String(r.id),
    missionId: String(r.mission_id),
    position: r.position,
    title: r.title,
    instructions: r.instructions,
    dependsOn: r.depends_on ?? [],
    status: r.status,
    attempts: r.attempts,
    kind: r.kind,
    priority: r.priority,
    tier: r.tier,
    summary: r.summary,
    result: r.result,
    tokensIn: num(r.tokens_in),
    tokensOut: num(r.tokens_out),
    costEur: num(r.cost_eur),
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    error: r.error,
  };
}

/** Stockage PostgreSQL (production). */
function createPgStore(pool) {
  const q = (text, params) => pool.query(text, params);

  async function counts(missionId) {
    const { rows } = await q('SELECT status, count(*)::int AS n FROM mission_steps WHERE mission_id = $1 GROUP BY status', [missionId]);
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }

  return {
    async init() {
      await q(DDL);
    },

    /** Après une coupure : les étapes dont le bail a expiré repartent dans la file. */
    async recoverLeases() {
      const { rowCount } = await q(
        `UPDATE mission_steps SET status = 'planifiee', lease_until = NULL, updated_at = now()
         WHERE status = 'en_cours' AND lease_until IS NOT NULL AND lease_until < now()`,
      );
      return rowCount;
    },

    async createMission({ owner, objective, criteria = [], budgetEur = 5, maxAgents = 200, steps = [] }) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query(
          `INSERT INTO missions (owner, objective, success_criteria, status, orchestrated, budget_eur, max_agents)
           VALUES ($1, $2, $3, 'planifiee', true, $4, $5) RETURNING *`,
          [owner, objective, JSON.stringify(criteria), budgetEur, maxAgents],
        );
        const mission = rows[0];
        // Insertion par lots : une mission peut compter des milliers d'étapes.
        for (let i = 0; i < steps.length; i += 500) {
          const chunk = steps.slice(i, i + 500);
          const values = [];
          const params = [];
          chunk.forEach((s, k) => {
            const b = k * 8;
            values.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8})`);
            params.push(mission.id, s.position, s.title.slice(0, 300), s.instructions ?? '', s.dependsOn ?? [], s.kind ?? 'reflexion', s.priority ?? 0, s.tier ?? 'rapide');
          });
          await client.query(
            `INSERT INTO mission_steps (mission_id, position, title, instructions, depends_on, kind, priority, tier) VALUES ${values.join(',')}`,
            params,
          );
        }
        await client.query(`INSERT INTO mission_events (mission_id, kind, detail) VALUES ($1, 'creation', $2)`, [mission.id, `${steps.length} étapes`]);
        await client.query('COMMIT');
        return mapMission(mission, { planifiee: steps.length });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async getMission(id) {
      const { rows } = await q('SELECT * FROM missions WHERE id = $1', [id]);
      return rows[0] ? mapMission(rows[0], await counts(id)) : null;
    },

    async listMissions(owner, limit = 30) {
      const { rows } = owner
        ? await q('SELECT * FROM missions WHERE orchestrated AND owner = $1 ORDER BY created_at DESC LIMIT $2', [owner, limit])
        : await q('SELECT * FROM missions WHERE orchestrated ORDER BY created_at DESC LIMIT $1', [limit]);
      return Promise.all(rows.map(async (r) => mapMission(r, await counts(r.id))));
    },

    async listSteps(missionId, { status, offset = 0, limit = 200 } = {}) {
      const { rows } = status
        ? await q('SELECT * FROM mission_steps WHERE mission_id = $1 AND status = $2 ORDER BY position OFFSET $3 LIMIT $4', [missionId, status, offset, limit])
        : await q('SELECT * FROM mission_steps WHERE mission_id = $1 ORDER BY position OFFSET $2 LIMIT $3', [missionId, offset, limit]);
      return rows.map(mapStep);
    },

    async stepResults(missionId, positions) {
      if (!positions.length) return [];
      const { rows } = await q('SELECT position, title, result FROM mission_steps WHERE mission_id = $1 AND position = ANY($2)', [missionId, positions]);
      return rows;
    },

    async events(missionId, limit = 50) {
      const { rows } = await q('SELECT kind, detail, step_id, created_at FROM mission_events WHERE mission_id = $1 ORDER BY id DESC LIMIT $2', [missionId, limit]);
      return rows;
    },

    async setMission(id, fields) {
      const cols = { status: 'status', report: 'report', scope: 'scope', approvedAt: 'approved_at', approvedBy: 'approved_by', budgetEur: 'budget_eur', maxAgents: 'max_agents' };
      const sets = [];
      const params = [];
      for (const [k, v] of Object.entries(fields)) {
        if (!cols[k]) continue;
        params.push(k === 'scope' ? JSON.stringify(v) : v);
        sets.push(`${cols[k]} = $${params.length}`);
      }
      if (!sets.length) return;
      params.push(id);
      await q(`UPDATE missions SET ${sets.join(', ')}, updated_at = now() WHERE id = $${params.length}`, params);
    },

    async event(missionId, kind, detail = '', stepId = null) {
      await q('INSERT INTO mission_events (mission_id, step_id, kind, detail) VALUES ($1, $2, $3, $4)', [missionId, stepId, kind, String(detail).slice(0, 2000)]);
    },

    /** Missions en cours qui peuvent avancer, avec leur nombre d'étapes en exécution. */
    async activeMissions() {
      const { rows } = await q(
        `SELECT m.*, (SELECT count(*)::int FROM mission_steps s WHERE s.mission_id = m.id AND s.status = 'en_cours') AS running
         FROM missions m WHERE m.orchestrated AND m.status = 'en_cours' AND m.approved_at IS NOT NULL`,
      );
      return rows.map((r) => ({ ...mapMission(r), running: r.running }));
    },

    /**
     * Réserve jusqu'à `limit` étapes prêtes (dépendances réussies), par priorité, avec un bail :
     * deux orchestrateurs ne prennent jamais la même étape (SKIP LOCKED).
     */
    async claim(missionId, limit, leaseMs) {
      const { rows } = await q(
        `WITH ready AS (
           SELECT s.id FROM mission_steps s
           WHERE s.mission_id = $1 AND s.status = 'planifiee'
             AND (s.next_attempt_at IS NULL OR s.next_attempt_at <= now())
             AND NOT EXISTS (
               SELECT 1 FROM mission_steps d
               WHERE d.mission_id = s.mission_id AND d.position = ANY(s.depends_on) AND d.status <> 'reussie')
           ORDER BY s.priority DESC, s.position
           LIMIT $2 FOR UPDATE OF s SKIP LOCKED)
         UPDATE mission_steps t SET status = 'en_cours', attempts = t.attempts + 1, started_at = now(),
           lease_until = now() + ($3 || ' milliseconds')::interval, updated_at = now()
         FROM ready WHERE t.id = ready.id RETURNING t.*`,
        [missionId, limit, String(leaseMs)],
      );
      return rows.map(mapStep);
    },

    async finishStep(step, { status, result = null, summary = null, usage = {}, costEur = 0, error = null, retryAt = null }) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `UPDATE mission_steps SET status = $2, result = COALESCE($3, result), summary = COALESCE($4, summary),
             tokens_in = tokens_in + $5, tokens_out = tokens_out + $6, cost_eur = cost_eur + $7, error = $8,
             finished_at = CASE WHEN $2 IN ('reussie', 'echouee', 'annulee') THEN now() ELSE finished_at END,
             next_attempt_at = $9, lease_until = NULL, updated_at = now()
           WHERE id = $1`,
          [step.id, status, result, summary, usage.input ?? 0, usage.output ?? 0, costEur, error, retryAt],
        );
        if (costEur) await client.query('UPDATE missions SET spent_eur = spent_eur + $2, updated_at = now() WHERE id = $1', [step.missionId, costEur]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    },

    /** Étapes qui ne pourront jamais partir (une dépendance a échoué ou attend le bureau), en cascade. */
    async blockDependents(missionId) {
      let total = 0;
      for (;;) {
        const { rowCount } = await q(
          `UPDATE mission_steps s SET status = 'bloquee', error = $2, updated_at = now()
           WHERE s.mission_id = $1 AND s.status = 'planifiee' AND EXISTS (
             SELECT 1 FROM mission_steps d WHERE d.mission_id = s.mission_id AND d.position = ANY(s.depends_on)
               AND d.status IN ('echouee', 'bloquee', 'annulee'))`,
          [missionId, 'Dépend d’une étape en échec ou à confier au bureau'],
        );
        total += rowCount;
        if (!rowCount) return total;
      }
    },

    async addSpend(missionId, eur) {
      await q('UPDATE missions SET spent_eur = spent_eur + $2, updated_at = now() WHERE id = $1', [missionId, eur]);
    },

    async addEvidence(stepId, type, description, content) {
      await q('INSERT INTO mission_evidence (step_id, type, description, content, verified) VALUES ($1, $2, $3, $4, true)', [stepId, type, description, content]);
    },

    async cancelPending(missionId) {
      await q(`UPDATE mission_steps SET status = 'annulee', lease_until = NULL, updated_at = now() WHERE mission_id = $1 AND status IN ('planifiee', 'bloquee')`, [missionId]);
    },

    async close() {
      await pool.end();
    },
  };
}

/** Stockage en mémoire, même interface (tests, démonstration). */
function createMemoryStore() {
  let nextMission = 1;
  let nextStep = 1;
  const missions = new Map();
  const steps = new Map(); // missionId → étapes
  const events = new Map();
  const now = () => Date.now();

  const countsOf = (id) => (steps.get(id) ?? []).reduce((acc, s) => ((acc[s.status] = (acc[s.status] ?? 0) + 1), acc), {});
  const view = (m) => ({ ...m, counts: countsOf(m.id) });

  return {
    async init() {},
    async recoverLeases() {
      let n = 0;
      for (const list of steps.values())
        for (const s of list)
          if (s.status === 'en_cours' && s.leaseUntil && s.leaseUntil < now()) {
            s.status = 'planifiee';
            s.leaseUntil = null;
            n++;
          }
      return n;
    },
    async createMission({ owner, objective, criteria = [], budgetEur = 5, maxAgents = 200, steps: list = [] }) {
      const id = String(nextMission++);
      const m = { id, owner, objective, criteria, status: 'planifiee', report: null, orchestrated: true, budgetEur, spentEur: 0, maxAgents, scope: {}, approvedAt: null, approvedBy: null, createdAt: new Date() };
      missions.set(id, m);
      steps.set(
        id,
        list.map((s) => ({ id: String(nextStep++), missionId: id, position: s.position, title: s.title, instructions: s.instructions ?? '', dependsOn: s.dependsOn ?? [], status: 'planifiee', attempts: 0, kind: s.kind ?? 'reflexion', priority: s.priority ?? 0, tier: s.tier ?? 'rapide', summary: null, result: null, tokensIn: 0, tokensOut: 0, costEur: 0, leaseUntil: null, nextAttemptAt: null, error: null })),
      );
      events.set(id, [{ kind: 'creation', detail: `${list.length} étapes`, created_at: new Date() }]);
      return view(m);
    },
    async getMission(id) {
      const m = missions.get(String(id));
      return m ? view(m) : null;
    },
    async listMissions(owner, limit = 30) {
      return [...missions.values()].filter((m) => !owner || m.owner === owner).reverse().slice(0, limit).map(view);
    },
    async listSteps(missionId, { status, offset = 0, limit = 200 } = {}) {
      return (steps.get(String(missionId)) ?? []).filter((s) => !status || s.status === status).slice(offset, offset + limit).map((s) => ({ ...s }));
    },
    async stepResults(missionId, positions) {
      return (steps.get(String(missionId)) ?? []).filter((s) => positions.includes(s.position)).map((s) => ({ position: s.position, title: s.title, result: s.result }));
    },
    async events(missionId, limit = 50) {
      return (events.get(String(missionId)) ?? []).slice(-limit).reverse();
    },
    async setMission(id, fields) {
      Object.assign(missions.get(String(id)) ?? {}, fields);
    },
    async event(missionId, kind, detail = '') {
      events.get(String(missionId))?.push({ kind, detail, created_at: new Date() });
    },
    async activeMissions() {
      return [...missions.values()]
        .filter((m) => m.status === 'en_cours' && m.approvedAt)
        .map((m) => ({ ...m, running: (steps.get(m.id) ?? []).filter((s) => s.status === 'en_cours').length }));
    },
    async claim(missionId, limit, leaseMs) {
      const list = steps.get(String(missionId)) ?? [];
      const done = new Set(list.filter((s) => s.status === 'reussie').map((s) => s.position));
      const ready = list
        .filter((s) => s.status === 'planifiee' && (!s.nextAttemptAt || s.nextAttemptAt <= now()) && s.dependsOn.every((p) => done.has(p)))
        .sort((a, b) => b.priority - a.priority || a.position - b.position)
        .slice(0, limit);
      for (const s of ready) {
        s.status = 'en_cours';
        s.attempts++;
        s.startedAt = new Date();
        s.leaseUntil = now() + leaseMs;
      }
      return ready.map((s) => ({ ...s }));
    },
    async finishStep(step, { status, result = null, summary = null, usage = {}, costEur = 0, error = null, retryAt = null }) {
      const s = (steps.get(step.missionId) ?? []).find((x) => x.id === step.id);
      if (!s) return;
      Object.assign(s, { status, result: result ?? s.result, summary: summary ?? s.summary, error, nextAttemptAt: retryAt ? new Date(retryAt).getTime() : null, leaseUntil: null });
      s.tokensIn += usage.input ?? 0;
      s.tokensOut += usage.output ?? 0;
      s.costEur += costEur;
      if (['reussie', 'echouee', 'annulee'].includes(status)) s.finishedAt = new Date();
      const m = missions.get(step.missionId);
      if (m) m.spentEur += costEur;
    },
    async addEvidence() {},
    async blockDependents(missionId) {
      const list = steps.get(String(missionId)) ?? [];
      let total = 0;
      for (;;) {
        const dead = new Set(list.filter((s) => ['echouee', 'bloquee', 'annulee'].includes(s.status)).map((s) => s.position));
        const stuck = list.filter((s) => s.status === 'planifiee' && s.dependsOn.some((p) => dead.has(p)));
        for (const s of stuck) Object.assign(s, { status: 'bloquee', error: 'Dépend d’une étape en échec ou à confier au bureau' });
        total += stuck.length;
        if (!stuck.length) return total;
      }
    },
    async addSpend(missionId, eur) {
      const m = missions.get(String(missionId));
      if (m) m.spentEur += eur;
    },
    async cancelPending(missionId) {
      for (const s of steps.get(String(missionId)) ?? []) if (['planifiee', 'bloquee'].includes(s.status)) s.status = 'annulee';
    },
    /** Tests : simule une coupure (baux expirés). */
    expireLeases() {
      for (const list of steps.values()) for (const s of list) if (s.status === 'en_cours') s.leaseUntil = now() - 1;
    },
    async close() {},
  };
}

module.exports = { createPgStore, createMemoryStore, DDL };
