// STELLA — moteur de missions : stockage et règles métier (PostgreSQL).
// Les règles sont imposées ici, pas laissées au modèle :
//  - une étape ne démarre que si ses dépendances sont réussies ;
//  - une étape ne passe « reussie » qu'avec au moins une preuve vérifiée ;
//  - une mission ne se clôt que si toutes ses étapes sont réussies ou annulées ;
//  - chaque transition est journalisée.
import pg from 'pg';

export const STEP_STATES = ['planifiee', 'en_cours', 'bloquee', 'reussie', 'echouee', 'annulee'];
export const MISSION_STATES = ['planifiee', 'en_cours', 'bloquee', 'reussie', 'echouee', 'annulee'];
export const EVIDENCE_TYPES = ['fichier', 'commande', 'test', 'url', 'capture', 'calcul', 'autre'];
const MAX_ATTEMPTS = 3;

const SCHEMA_VERSION = 1;
const DDL = `
CREATE TABLE IF NOT EXISTS mission_schema (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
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
CREATE INDEX IF NOT EXISTS mission_steps_mission ON mission_steps (mission_id, position);
CREATE INDEX IF NOT EXISTS mission_events_mission ON mission_events (mission_id, id);
`;

export class MissionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MissionError';
  }
}

export function createStore(connectionString) {
  const pool = new pg.Pool({ connectionString, max: 4, application_name: 'stella-missions' });
  pool.on('error', () => undefined);

  async function tx(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function log(db, missionId, stepId, kind, detail = '') {
    await db.query(
      'INSERT INTO mission_events (mission_id, step_id, kind, detail) VALUES ($1, $2, $3, $4)',
      [missionId, stepId, kind, detail],
    );
  }

  async function lockStep(db, stepId) {
    const { rows } = await db.query('SELECT * FROM mission_steps WHERE id = $1 FOR UPDATE', [stepId]);
    if (!rows[0]) throw new MissionError(`Étape ${stepId} introuvable`);
    const mission = await db.query('SELECT * FROM missions WHERE id = $1 FOR UPDATE', [rows[0].mission_id]);
    if (['reussie', 'annulee', 'echouee'].includes(mission.rows[0].status)) {
      throw new MissionError(`La mission ${mission.rows[0].id} est close (${mission.rows[0].status})`);
    }
    return { step: rows[0], mission: mission.rows[0] };
  }

  async function touchMission(db, missionId, status) {
    await db.query('UPDATE missions SET status = COALESCE($2, status), updated_at = now() WHERE id = $1', [
      missionId,
      status ?? null,
    ]);
  }

  return {
    async migrate() {
      await tx(async (db) => {
        await db.query('SELECT pg_advisory_xact_lock(73917001)');
        await db.query(DDL);
        await db.query('INSERT INTO mission_schema (version) VALUES ($1) ON CONFLICT DO NOTHING', [SCHEMA_VERSION]);
      });
    },

    async createMission({ objective, successCriteria = [], steps }) {
      if (!Array.isArray(steps) || steps.length === 0) {
        throw new MissionError('Une mission doit comporter au moins une étape');
      }
      steps.forEach((step, index) => {
        for (const dep of step.dependsOn ?? []) {
          if (!Number.isInteger(dep) || dep < 1 || dep > index) {
            throw new MissionError(
              `Étape ${index + 1} : une dépendance doit désigner une étape précédente (1 à ${index}), reçu ${dep}`,
            );
          }
        }
      });
      return tx(async (db) => {
        const { rows } = await db.query(
          'INSERT INTO missions (objective, success_criteria) VALUES ($1, $2) RETURNING id',
          [objective, JSON.stringify(successCriteria)],
        );
        const missionId = rows[0].id;
        for (const [index, step] of steps.entries()) {
          await db.query(
            `INSERT INTO mission_steps (mission_id, position, title, instructions, agent, depends_on)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [missionId, index + 1, step.title, step.instructions ?? '', step.agent ?? null, step.dependsOn ?? []],
          );
        }
        await log(db, missionId, null, 'creation', `${steps.length} étape(s)`);
        return missionId;
      }).then((id) => this.getMission(id));
    },

    async listMissions({ status } = {}) {
      const { rows } = await pool.query(
        `SELECT m.id, m.objective, m.status, m.updated_at,
                count(s.*) AS steps, count(s.*) FILTER (WHERE s.status = 'reussie') AS done
         FROM missions m LEFT JOIN mission_steps s ON s.mission_id = m.id
         WHERE ($1::text IS NULL OR m.status = $1)
         GROUP BY m.id ORDER BY m.updated_at DESC LIMIT 50`,
        [status ?? null],
      );
      return rows.map((r) => ({ ...r, id: Number(r.id), steps: Number(r.steps), done: Number(r.done) }));
    },

    async getMission(missionId) {
      const mission = await pool.query('SELECT * FROM missions WHERE id = $1', [missionId]);
      if (!mission.rows[0]) throw new MissionError(`Mission ${missionId} introuvable`);
      const steps = await pool.query('SELECT * FROM mission_steps WHERE mission_id = $1 ORDER BY position', [missionId]);
      const evidence = await pool.query(
        `SELECT e.* FROM mission_evidence e JOIN mission_steps s ON s.id = e.step_id
         WHERE s.mission_id = $1 ORDER BY e.id`,
        [missionId],
      );
      const events = await pool.query(
        'SELECT kind, step_id, detail, created_at FROM mission_events WHERE mission_id = $1 ORDER BY id DESC LIMIT 20',
        [missionId],
      );
      const done = new Set(steps.rows.filter((s) => s.status === 'reussie').map((s) => s.position));
      return {
        id: Number(mission.rows[0].id),
        objective: mission.rows[0].objective,
        successCriteria: mission.rows[0].success_criteria,
        status: mission.rows[0].status,
        report: mission.rows[0].report,
        steps: steps.rows.map((s) => ({
          id: Number(s.id),
          position: s.position,
          title: s.title,
          instructions: s.instructions,
          agent: s.agent,
          dependsOn: s.depends_on,
          status: s.status,
          attempts: s.attempts,
          summary: s.summary,
          ready: s.status === 'planifiee' && s.depends_on.every((d) => done.has(d)),
          evidence: evidence.rows
            .filter((e) => Number(e.step_id) === Number(s.id))
            .map((e) => ({ id: Number(e.id), type: e.type, description: e.description, content: e.content, verified: e.verified })),
        })),
        recentEvents: events.rows.reverse(),
      };
    },

    async startStep(stepId) {
      await tx(async (db) => {
        const { step, mission } = await lockStep(db, stepId);
        if (!['planifiee', 'echouee', 'bloquee'].includes(step.status)) {
          throw new MissionError(`L'étape ${stepId} est déjà « ${step.status} »`);
        }
        if (step.attempts >= MAX_ATTEMPTS) {
          throw new MissionError(`L'étape ${stepId} a atteint ${MAX_ATTEMPTS} tentatives : demander l'avis de l'utilisateur`);
        }
        const deps = await db.query(
          `SELECT position, status FROM mission_steps WHERE mission_id = $1 AND position = ANY($2::int[])`,
          [mission.id, step.depends_on],
        );
        const pending = deps.rows.filter((d) => d.status !== 'reussie').map((d) => d.position);
        if (pending.length) {
          throw new MissionError(`Dépendances non réussies : étape(s) ${pending.join(', ')}`);
        }
        await db.query(
          "UPDATE mission_steps SET status = 'en_cours', attempts = attempts + 1, updated_at = now() WHERE id = $1",
          [stepId],
        );
        await touchMission(db, mission.id, 'en_cours');
        await log(db, mission.id, stepId, 'demarrage', `tentative ${step.attempts + 1}`);
      });
    },

    async addEvidence(stepId, { type, description, content = '', verified = false }) {
      if (!EVIDENCE_TYPES.includes(type)) throw new MissionError(`Type de preuve inconnu : ${type}`);
      return tx(async (db) => {
        const { step, mission } = await lockStep(db, stepId);
        const { rows } = await db.query(
          `INSERT INTO mission_evidence (step_id, type, description, content, verified)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [stepId, type, description, content, verified],
        );
        await touchMission(db, mission.id);
        await log(db, mission.id, step.id, 'preuve', `${type}${verified ? ' (vérifiée)' : ''} : ${description}`);
        return Number(rows[0].id);
      });
    },

    async completeStep(stepId, { summary }) {
      await tx(async (db) => {
        const { step, mission } = await lockStep(db, stepId);
        if (step.status !== 'en_cours') {
          throw new MissionError(`Seule une étape « en_cours » peut réussir (actuellement « ${step.status} »)`);
        }
        const proof = await db.query('SELECT 1 FROM mission_evidence WHERE step_id = $1 AND verified LIMIT 1', [stepId]);
        if (!proof.rowCount) {
          throw new MissionError(
            "Refusé : aucune preuve vérifiée pour cette étape. Ajoute une preuve (evidence_add, verified=true) après l'avoir contrôlée.",
          );
        }
        await db.query("UPDATE mission_steps SET status = 'reussie', summary = $2, updated_at = now() WHERE id = $1", [
          stepId,
          summary,
        ]);
        await touchMission(db, mission.id);
        await log(db, mission.id, stepId, 'reussite', summary);
      });
    },

    async failStep(stepId, { reason }) {
      await tx(async (db) => {
        const { step, mission } = await lockStep(db, stepId);
        if (step.status !== 'en_cours') throw new MissionError(`L'étape ${stepId} n'est pas en cours`);
        await db.query("UPDATE mission_steps SET status = 'echouee', summary = $2, updated_at = now() WHERE id = $1", [
          stepId,
          reason,
        ]);
        await touchMission(db, mission.id);
        await log(db, mission.id, stepId, 'echec', reason);
      });
    },

    async blockStep(stepId, { reason }) {
      await tx(async (db) => {
        const { step, mission } = await lockStep(db, stepId);
        if (!['planifiee', 'en_cours'].includes(step.status)) {
          throw new MissionError(`L'étape ${stepId} ne peut pas être bloquée depuis « ${step.status} »`);
        }
        await db.query("UPDATE mission_steps SET status = 'bloquee', summary = $2, updated_at = now() WHERE id = $1", [
          stepId,
          reason,
        ]);
        await touchMission(db, mission.id, 'bloquee');
        await log(db, mission.id, stepId, 'blocage', reason);
      });
    },

    async completeMission(missionId, { report }) {
      await tx(async (db) => {
        const { rows } = await db.query('SELECT * FROM missions WHERE id = $1 FOR UPDATE', [missionId]);
        if (!rows[0]) throw new MissionError(`Mission ${missionId} introuvable`);
        if (['reussie', 'annulee', 'echouee'].includes(rows[0].status)) {
          throw new MissionError(`La mission ${missionId} est déjà close (${rows[0].status})`);
        }
        const open = await db.query(
          "SELECT position, status FROM mission_steps WHERE mission_id = $1 AND status NOT IN ('reussie', 'annulee') ORDER BY position",
          [missionId],
        );
        if (open.rowCount) {
          throw new MissionError(
            `Refusé : étape(s) non terminée(s) : ${open.rows.map((s) => `${s.position} (${s.status})`).join(', ')}`,
          );
        }
        await db.query("UPDATE missions SET status = 'reussie', report = $2, updated_at = now() WHERE id = $1", [
          missionId,
          report,
        ]);
        await log(db, missionId, null, 'cloture', 'mission réussie');
      });
    },

    async cancelMission(missionId, { reason }) {
      await tx(async (db) => {
        const { rows } = await db.query('SELECT status FROM missions WHERE id = $1 FOR UPDATE', [missionId]);
        if (!rows[0]) throw new MissionError(`Mission ${missionId} introuvable`);
        if (['reussie', 'annulee', 'echouee'].includes(rows[0].status)) {
          throw new MissionError(`La mission ${missionId} est déjà close (${rows[0].status})`);
        }
        await db.query("UPDATE missions SET status = 'annulee', report = $2, updated_at = now() WHERE id = $1", [
          missionId,
          reason,
        ]);
        await db.query(
          "UPDATE mission_steps SET status = 'annulee', updated_at = now() WHERE mission_id = $1 AND status NOT IN ('reussie')",
          [missionId],
        );
        await log(db, missionId, null, 'annulation', reason);
      });
    },

    close: () => pool.end(),
    pool,
  };
}
