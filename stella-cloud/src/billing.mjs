// Comptes, jetons de licence et registre de crédits (PostgreSQL).
//
// Registre : le solde n'est jamais stocké ni modifié directement. Chaque mouvement est une écriture
// immuable (credit_entries) ; le solde disponible est leur somme. Une réservation (hold, négative)
// bloque des crédits avant un appel IA ; le règlement l'annule (release) et inscrit le coût réel
// (usage), dans la même transaction. Le verrou sur la ligne du compte sérialise les réservations
// concurrentes : un client ne peut pas dépasser son solde avec des appels en parallèle.
import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { getPlan } from './plans.mjs';

const DDL = `
CREATE TABLE IF NOT EXISTS accounts (
  id bigserial PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL DEFAULT '',
  plan text NOT NULL DEFAULT 'starter',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS api_tokens (
  id bigserial PRIMARY KEY,
  account_id bigint NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  label text NOT NULL DEFAULT '',
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE TABLE IF NOT EXISTS credit_entries (
  id bigserial PRIMARY KEY,
  account_id bigint NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('grant', 'purchase', 'hold', 'release', 'usage', 'refund', 'adjustment')),
  amount_micro bigint NOT NULL,
  reservation_id bigint,
  reference text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS reservations (
  id bigserial PRIMARY KEY,
  account_id bigint NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  model text NOT NULL,
  amount_micro bigint NOT NULL CHECK (amount_micro >= 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'settled', 'released')),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);
CREATE TABLE IF NOT EXISTS usage_events (
  id bigserial PRIMARY KEY,
  account_id bigint NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  reservation_id bigint REFERENCES reservations(id),
  model text NOT NULL,
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  cache_creation_tokens integer NOT NULL DEFAULT 0,
  cache_read_tokens integer NOT NULL DEFAULT 0,
  cost_micro bigint NOT NULL,
  price_micro bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS credit_entries_account ON credit_entries (account_id, id);
CREATE INDEX IF NOT EXISTS usage_events_account ON usage_events (account_id, created_at);
-- Un paiement (référence fournisseur) ne peut créditer qu'une seule fois.
CREATE UNIQUE INDEX IF NOT EXISTS credit_entries_payment_once ON credit_entries (reference)
  WHERE kind IN ('grant', 'purchase') AND reference <> '';
`;

export class BillingError extends Error {
  constructor(message, status = 402) {
    super(message);
    this.status = status;
  }
}

const hashToken = (token) => createHash('sha256').update(token).digest('hex');

export function createBilling(connectionString) {
  const pool = new pg.Pool({ connectionString, max: 10, application_name: 'stella-cloud' });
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

  async function balanceOf(db, accountId) {
    const { rows } = await db.query(
      'SELECT COALESCE(sum(amount_micro), 0)::bigint AS balance FROM credit_entries WHERE account_id = $1',
      [accountId],
    );
    return Number(rows[0].balance);
  }

  return {
    pool,
    close: () => pool.end(),

    async migrate() {
      await tx(async (db) => {
        await db.query('SELECT pg_advisory_xact_lock(73917101)');
        await db.query(DDL);
      });
    },

    async createAccount({ email, name = '', plan = 'starter' }) {
      getPlan(plan);
      const { rows } = await pool.query(
        'INSERT INTO accounts (email, name, plan) VALUES (lower($1), $2, $3) RETURNING id',
        [email, name, plan],
      );
      return Number(rows[0].id);
    },

    async setPlan(accountId, plan) {
      getPlan(plan);
      await pool.query('UPDATE accounts SET plan = $2 WHERE id = $1', [accountId, plan]);
    },

    async setStatus(accountId, status) {
      await pool.query('UPDATE accounts SET status = $2 WHERE id = $1', [accountId, status]);
    },

    /** Émet un jeton de licence ; seul son empreinte est stockée. Le jeton n'est montré qu'une fois. */
    async issueToken(accountId, label = '') {
      const token = `stl_${randomBytes(24).toString('base64url')}`;
      await pool.query('INSERT INTO api_tokens (account_id, token_hash, label) VALUES ($1, $2, $3)', [
        accountId,
        hashToken(token),
        label,
      ]);
      return token;
    },

    async revokeToken(token) {
      await pool.query('UPDATE api_tokens SET revoked_at = now() WHERE token_hash = $1', [hashToken(token)]);
    },

    /** Résout un jeton en compte actif, ou lève une erreur 401/403. */
    async authenticate(token) {
      if (!token || !token.startsWith('stl_')) throw new BillingError('Jeton de licence manquant ou invalide', 401);
      const { rows } = await pool.query(
        `UPDATE api_tokens t SET last_used_at = now() FROM accounts a
         WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND a.id = t.account_id
         RETURNING a.id, a.email, a.plan, a.status`,
        [hashToken(token)],
      );
      const account = rows[0];
      if (!account) throw new BillingError('Jeton de licence invalide ou révoqué', 401);
      if (account.status !== 'active') throw new BillingError('Compte suspendu', 403);
      return { id: Number(account.id), email: account.email, plan: account.plan };
    },

    /** Crédite un compte. `reference` (identifiant du paiement) empêche un double crédit. */
    async credit(accountId, amountMicro, { kind = 'grant', reference = '' } = {}) {
      if (!['grant', 'purchase', 'refund', 'adjustment'].includes(kind)) throw new Error(`Type de crédit invalide : ${kind}`);
      if (!Number.isInteger(amountMicro)) throw new Error('Montant entier en micro-dollars requis');
      try {
        await pool.query(
          'INSERT INTO credit_entries (account_id, kind, amount_micro, reference) VALUES ($1, $2, $3, $4)',
          [accountId, kind, amountMicro, reference],
        );
        return true;
      } catch (error) {
        if (error.code === '23505') return false; // paiement déjà crédité
        throw error;
      }
    },

    balance: (accountId) => balanceOf(pool, accountId),

    /** Bloque `amountMicro` avant un appel IA ; refuse si le solde disponible est insuffisant. */
    async reserve(accountId, model, amountMicro) {
      return tx(async (db) => {
        await db.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [accountId]);
        const available = await balanceOf(db, accountId);
        if (available < amountMicro) {
          throw new BillingError(
            `Crédits insuffisants : ${(available / 1e6).toFixed(4)} $ disponibles, ${(amountMicro / 1e6).toFixed(4)} $ nécessaires pour cette requête`,
          );
        }
        const { rows } = await db.query(
          'INSERT INTO reservations (account_id, model, amount_micro) VALUES ($1, $2, $3) RETURNING id',
          [accountId, model, amountMicro],
        );
        const id = Number(rows[0].id);
        await db.query(
          "INSERT INTO credit_entries (account_id, kind, amount_micro, reservation_id) VALUES ($1, 'hold', $2, $3)",
          [accountId, -amountMicro, id],
        );
        return id;
      });
    },

    /** Annule la réservation et débite le prix réel, avec la trace de consommation. */
    async settle(reservationId, { model, usage, costMicro, priceMicro }) {
      await tx(async (db) => {
        const { rows } = await db.query('SELECT * FROM reservations WHERE id = $1 FOR UPDATE', [reservationId]);
        const r = rows[0];
        if (!r || r.status !== 'open') throw new Error(`Réservation ${reservationId} introuvable ou déjà close`);
        await db.query(
          "INSERT INTO credit_entries (account_id, kind, amount_micro, reservation_id) VALUES ($1, 'release', $2, $3)",
          [r.account_id, Number(r.amount_micro), reservationId],
        );
        await db.query(
          "INSERT INTO credit_entries (account_id, kind, amount_micro, reservation_id, reference) VALUES ($1, 'usage', $2, $3, $4)",
          [r.account_id, -priceMicro, reservationId, model],
        );
        await db.query(
          `INSERT INTO usage_events (account_id, reservation_id, model, input_tokens, output_tokens,
             cache_creation_tokens, cache_read_tokens, cost_micro, price_micro)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            r.account_id,
            reservationId,
            model,
            usage.input_tokens ?? 0,
            usage.output_tokens ?? 0,
            usage.cache_creation_input_tokens ?? 0,
            usage.cache_read_input_tokens ?? 0,
            costMicro,
            priceMicro,
          ],
        );
        await db.query("UPDATE reservations SET status = 'settled', closed_at = now() WHERE id = $1", [reservationId]);
      });
    },

    /** Libère une réservation sans rien débiter (échec de l'appel en amont). */
    async release(reservationId) {
      await tx(async (db) => {
        const { rows } = await db.query('SELECT * FROM reservations WHERE id = $1 FOR UPDATE', [reservationId]);
        const r = rows[0];
        if (!r || r.status !== 'open') return;
        await db.query(
          "INSERT INTO credit_entries (account_id, kind, amount_micro, reservation_id) VALUES ($1, 'release', $2, $3)",
          [r.account_id, Number(r.amount_micro), reservationId],
        );
        await db.query("UPDATE reservations SET status = 'released', closed_at = now() WHERE id = $1", [reservationId]);
      });
    },

    /** Synthèse pour la console : chiffre d'affaires IA, coût fournisseur et marge, par modèle. */
    async usageReport(accountId = null) {
      const { rows } = await pool.query(
        `SELECT model, count(*)::int AS calls, sum(input_tokens)::bigint AS input, sum(output_tokens)::bigint AS output,
                sum(cost_micro)::bigint AS cost, sum(price_micro)::bigint AS revenue
         FROM usage_events WHERE ($1::bigint IS NULL OR account_id = $1)
         GROUP BY model ORDER BY revenue DESC`,
        [accountId],
      );
      return rows.map((r) => ({
        model: r.model,
        calls: r.calls,
        inputTokens: Number(r.input),
        outputTokens: Number(r.output),
        costUsd: Number(r.cost) / 1e6,
        revenueUsd: Number(r.revenue) / 1e6,
        marginUsd: (Number(r.revenue) - Number(r.cost)) / 1e6,
      }));
    },
  };
}
