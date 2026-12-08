import { ErrorTypes } from 'librechat-data-provider';
import type { KeyMethods } from '~/methods/key';
import type { DomainMigration } from './migrator';
import type { SqlExecutor } from '../pool';
import { encrypt, decrypt, encryptV3, decryptV3 } from '~/crypto';
import { insertTenant, newObjectId, scopedTenant, toIdString } from './common';
import logger from '~/config/winston';

/**
 * One row per (tenant, user, key name). Mongo tolerated legacy duplicates; the importer keeps
 * the newest. `expires_at` replaces the Mongo TTL index: expired rows are removed when read.
 */
export const keyMigrations: DomainMigration[] = [
  {
    domain: 'key',
    version: 1,
    sql: `CREATE TABLE user_keys (
      id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{24}$'),
      user_id text NOT NULL,
      name text NOT NULL,
      value text NOT NULL,
      expires_at timestamptz,
      tenant_id text
    );
    CREATE UNIQUE INDEX user_keys_user_name ON user_keys (tenant_id, user_id, name) NULLS NOT DISTINCT;
    CREATE INDEX user_keys_expires ON user_keys (expires_at) WHERE expires_at IS NOT NULL;`,
  },
];

const V3_PREFIX = 'v3:';

function decryptStoredKey(value: string): Promise<string> | string {
  return value.startsWith(V3_PREFIX) ? decryptV3(value) : decrypt(value);
}

const MATCH = 'user_id = $1 AND name = $2 AND ($3::text IS NULL OR tenant_id = $3)';

export function createPostgresKeyMethods(db: SqlExecutor): KeyMethods {
  /** The TTL monitor's job, done on read: an expired key is gone, not merely hidden. */
  async function purgeExpired(userId: string, name: string, tenant: string | null): Promise<void> {
    await db.query(`DELETE FROM user_keys WHERE ${MATCH} AND expires_at <= now()`, [
      userId,
      name,
      tenant,
    ]);
  }

  async function getUserKey({
    userId,
    name,
  }: {
    userId: string;
    name: string;
    activeOnly?: boolean;
  }): Promise<string> {
    const user = toIdString(userId);
    const tenant = scopedTenant('Key.getUserKey');
    await purgeExpired(user, name, tenant);
    const result = await db.query<{ value: string }>(
      `SELECT value FROM user_keys WHERE ${MATCH} LIMIT 1`,
      [user, name, tenant],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(JSON.stringify({ type: ErrorTypes.NO_USER_KEY }));
    }
    return await decryptStoredKey(row.value);
  }

  async function getUserKeyValues(params: {
    userId: string;
    name: string;
    activeOnly?: boolean;
  }): Promise<Record<string, string>> {
    const userValues = await getUserKey(params);
    try {
      return JSON.parse(userValues) as Record<string, string>;
    } catch (e) {
      logger.error('[getUserKeyValues]', e);
      throw new Error(JSON.stringify({ type: ErrorTypes.INVALID_USER_KEY }));
    }
  }

  async function getUserKeyExpiry({
    userId,
    name,
  }: {
    userId: string;
    name: string;
  }): Promise<{ expiresAt: Date | 'never' | null }> {
    const user = toIdString(userId);
    const tenant = scopedTenant('Key.getUserKeyExpiry');
    await purgeExpired(user, name, tenant);
    const result = await db.query<{ expires_at: Date | null }>(
      `SELECT expires_at FROM user_keys WHERE ${MATCH} LIMIT 1`,
      [user, name, tenant],
    );
    const row = result.rows[0];
    if (!row) {
      return { expiresAt: null };
    }
    return { expiresAt: row.expires_at || 'never' };
  }

  async function updateUserKey(
    params: Parameters<KeyMethods['updateUserKey']>[0],
  ): Promise<unknown> {
    const { userId, name, value, expiresAt = null, writeFormat = 'v3' } = params;
    const encryptedValue = writeFormat === 'legacy' ? await encrypt(value) : encryptV3(value);
    const user = toIdString(userId);
    const tenant = scopedTenant('Key.updateUserKey');
    const expiry = expiresAt ? new Date(expiresAt) : null;
    const result = await db.query(
      `WITH updated AS (
         UPDATE user_keys SET value = $4, expires_at = $5
         WHERE id = (SELECT id FROM user_keys WHERE ${MATCH} ORDER BY id LIMIT 1)
         RETURNING id, user_id AS "userId", name, value, expires_at AS "expiresAt"
       ), inserted AS (
         INSERT INTO user_keys (id, user_id, name, value, expires_at, tenant_id)
         SELECT $6, $1, $2, $4, $5, $7 WHERE NOT EXISTS (SELECT 1 FROM updated)
         ON CONFLICT (tenant_id, user_id, name)
         DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
         RETURNING id, user_id AS "userId", name, value, expires_at AS "expiresAt"
       )
       SELECT * FROM updated UNION ALL SELECT * FROM inserted`,
      [
        user,
        name,
        tenant,
        encryptedValue,
        expiry,
        newObjectId(),
        insertTenant('Key.updateUserKey'),
      ],
    );
    const row = result.rows[0] as { id: string } | undefined;
    return row ? { _id: row.id, ...row } : null;
  }

  async function deleteUserKey(params: {
    userId: string;
    name?: string;
    all?: boolean;
  }): Promise<unknown> {
    const { userId, name, all = false } = params;
    const user = toIdString(userId);
    const tenant = scopedTenant('Key.deleteUserKey');
    if (all) {
      const result = await db.query(
        'DELETE FROM user_keys WHERE user_id = $1 AND ($2::text IS NULL OR tenant_id = $2)',
        [user, tenant],
      );
      return { acknowledged: true, deletedCount: result.rowCount ?? 0 };
    }
    const result = await db.query(
      `DELETE FROM user_keys WHERE id = (SELECT id FROM user_keys WHERE ${MATCH} ORDER BY id LIMIT 1)
       RETURNING id, user_id AS "userId", name, value, expires_at AS "expiresAt"`,
      [user, name ?? null, tenant],
    );
    const row = result.rows[0] as { id: string } | undefined;
    return row ? { _id: row.id, ...row } : null;
  }

  return { getUserKey, updateUserKey, deleteUserKey, getUserKeyValues, getUserKeyExpiry };
}
