import { Types } from 'mongoose';
import type { DeleteResult } from 'mongoose';
import type { PluginAuthMethods } from '~/methods/pluginAuth';
import type { DomainMigration } from './migrator';
import type { SqlExecutor } from '../pool';
import type {
  FindPluginAuthsByKeysParams,
  UpdatePluginAuthParams,
  DeletePluginAuthParams,
  FindPluginAuthParams,
  IPluginAuth,
} from '~/types';
import { errorMessage, insertTenant, newObjectId, scopedTenant } from './common';

export const pluginAuthMigrations: DomainMigration[] = [
  {
    domain: 'plugin_auth',
    version: 1,
    sql: `CREATE TABLE plugin_auths (
      id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{24}$'),
      user_id text NOT NULL,
      plugin_key text,
      auth_field text NOT NULL,
      value text NOT NULL,
      tenant_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX plugin_auths_credential
      ON plugin_auths (tenant_id, user_id, plugin_key, auth_field) NULLS NOT DISTINCT;`,
  },
];

interface PluginAuthRow {
  id: string;
  user_id: string;
  plugin_key: string | null;
  auth_field: string;
  value: string;
  tenant_id: string | null;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = 'id, user_id, plugin_key, auth_field, value, tenant_id, created_at, updated_at';

function toPluginAuth(row: PluginAuthRow): IPluginAuth {
  const auth: Record<string, unknown> = {
    _id: new Types.ObjectId(row.id),
    userId: row.user_id,
    authField: row.auth_field,
    value: row.value,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.plugin_key != null) {
    auth.pluginKey = row.plugin_key;
  }
  if (row.tenant_id != null) {
    auth.tenantId = row.tenant_id;
  }
  return auth as unknown as IPluginAuth;
}

function deleted(count: number | null): DeleteResult {
  return { acknowledged: true, deletedCount: count ?? 0 };
}

const tenant = (n: number) => `($${n}::text IS NULL OR tenant_id = $${n})`;

export function createPostgresPluginAuthMethods(db: SqlExecutor): PluginAuthMethods {
  async function findOnePluginAuth({
    userId,
    authField,
    pluginKey,
  }: FindPluginAuthParams): Promise<IPluginAuth | null> {
    try {
      /** As in Mongo, an omitted pluginKey matches the field under any plugin. */
      const result = await db.query<PluginAuthRow>(
        `SELECT ${COLUMNS} FROM plugin_auths
         WHERE user_id = $1 AND auth_field = $2 AND ($3::text IS NULL OR plugin_key = $3) AND ${tenant(4)}
         ORDER BY id LIMIT 1`,
        [userId, authField, pluginKey || null, scopedTenant('PluginAuth.findOne')],
      );
      return result.rows[0] ? toPluginAuth(result.rows[0]) : null;
    } catch (error) {
      throw new Error(`Failed to find plugin auth: ${errorMessage(error)}`);
    }
  }

  async function findPluginAuthsByKeys({
    userId,
    pluginKeys,
  }: FindPluginAuthsByKeysParams): Promise<IPluginAuth[]> {
    try {
      if (!pluginKeys || pluginKeys.length === 0) {
        return [];
      }
      const result = await db.query<PluginAuthRow>(
        `SELECT ${COLUMNS} FROM plugin_auths
         WHERE user_id = $1 AND plugin_key = ANY($2::text[]) AND ${tenant(3)} ORDER BY id`,
        [userId, pluginKeys, scopedTenant('PluginAuth.find')],
      );
      return result.rows.map(toPluginAuth);
    } catch (error) {
      throw new Error(`Failed to find plugin auths: ${errorMessage(error)}`);
    }
  }

  async function updatePluginAuth({
    userId,
    authField,
    pluginKey,
    value,
  }: UpdatePluginAuthParams): Promise<IPluginAuth> {
    try {
      const result = await db.query<PluginAuthRow>(
        `WITH updated AS (
           UPDATE plugin_auths SET value = $4, updated_at = now()
           WHERE id = (
             SELECT id FROM plugin_auths
             WHERE user_id = $1 AND auth_field = $2 AND ($3::text IS NULL OR plugin_key = $3) AND ${tenant(5)}
             ORDER BY id LIMIT 1
           )
           RETURNING ${COLUMNS}
         ), inserted AS (
           INSERT INTO plugin_auths (id, user_id, plugin_key, auth_field, value, tenant_id)
           SELECT $6, $1, $3, $2, $4, $7 WHERE NOT EXISTS (SELECT 1 FROM updated)
           ON CONFLICT (tenant_id, user_id, plugin_key, auth_field)
           DO UPDATE SET value = EXCLUDED.value, updated_at = now()
           RETURNING ${COLUMNS}
         )
         SELECT * FROM updated UNION ALL SELECT * FROM inserted`,
        [
          userId,
          authField,
          pluginKey ?? null,
          value,
          scopedTenant('PluginAuth.update'),
          newObjectId(),
          insertTenant('PluginAuth.update'),
        ],
      );
      return toPluginAuth(result.rows[0]);
    } catch (error) {
      throw new Error(`Failed to update plugin auth: ${errorMessage(error)}`);
    }
  }

  async function deletePluginAuth({
    userId,
    authField,
    pluginKey,
    all = false,
  }: DeletePluginAuthParams): Promise<DeleteResult> {
    try {
      if (all) {
        const result = await db.query(
          `DELETE FROM plugin_auths
           WHERE user_id = $1 AND ($2::text IS NULL OR plugin_key = $2) AND ${tenant(3)}`,
          [userId, pluginKey || null, scopedTenant('PluginAuth.deleteMany')],
        );
        return deleted(result.rowCount);
      }
      if (!authField) {
        throw new Error('authField is required when all is false');
      }
      /** Matches the Mongo method exactly: one field of the user, whichever plugin owns it. */
      const result = await db.query(
        `DELETE FROM plugin_auths WHERE id = (
           SELECT id FROM plugin_auths WHERE user_id = $1 AND auth_field = $2 AND ${tenant(3)}
           ORDER BY id LIMIT 1
         )`,
        [userId, authField, scopedTenant('PluginAuth.deleteOne')],
      );
      return deleted(result.rowCount);
    } catch (error) {
      throw new Error(`Failed to delete plugin auth: ${errorMessage(error)}`);
    }
  }

  async function deleteAllUserPluginAuths(userId: string): Promise<DeleteResult> {
    try {
      const result = await db.query(
        `DELETE FROM plugin_auths WHERE user_id = $1 AND ${tenant(2)}`,
        [userId, scopedTenant('PluginAuth.deleteMany')],
      );
      return deleted(result.rowCount);
    } catch (error) {
      throw new Error(`Failed to delete all user plugin auths: ${errorMessage(error)}`);
    }
  }

  return {
    findOnePluginAuth,
    findPluginAuthsByKeys,
    updatePluginAuth,
    deletePluginAuth,
    deleteAllUserPluginAuths,
  };
}
