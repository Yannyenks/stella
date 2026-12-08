import { Mongoose, Types } from 'mongoose';
import type { DeleteResult } from 'mongodb';
import type { PresetMethods } from '~/methods/preset';
import type { DomainMigration } from './migrator';
import type { SqlExecutor } from '../pool';
import { insertTenant, newObjectId, scopedTenant } from './common';
import presetSchema from '~/schema/preset';
import logger from '~/config/winston';

/**
 * The preset document lives in `data`; only what queries filter on is a column. Field casting
 * and unknown-field stripping reuse the Mongoose schema as a codec, on a private instance that
 * never connects, so stored values match what the Mongo backend would have written.
 */
export const presetMigrations: DomainMigration[] = [
  {
    domain: 'preset',
    version: 1,
    sql: `CREATE TABLE presets (
      id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{24}$'),
      user_id text NOT NULL,
      preset_id text NOT NULL,
      tenant_id text,
      data jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX presets_user_preset ON presets (tenant_id, user_id, preset_id) NULLS NOT DISTINCT;`,
  },
];

const codec = new Mongoose().model('Preset', presetSchema);

/** Columns and document metadata are owned by the table, never by the stored payload. */
const RESERVED = new Set(['_id', '__v', 'user', 'presetId', 'tenantId', 'createdAt', 'updatedAt']);

/** Casts the given fields exactly as a Mongoose `$set` would; rejects values it cannot cast. */
function castFields(fields: Record<string, unknown>): Record<string, unknown> {
  const doc = new codec(fields);
  const error = doc.validateSync();
  for (const [path, detail] of Object.entries(error?.errors ?? {})) {
    if (detail.name === 'CastError' && path in fields) {
      throw detail;
    }
  }
  const casted = doc.toObject({ depopulate: true }) as unknown as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(fields)) {
    if (!RESERVED.has(key) && casted[key] !== undefined) {
      result[key] = casted[key];
    }
  }
  return result;
}

/** Schema defaults an upsert applies to a newly inserted preset (e.g. `title: 'New Chat'`). */
function insertDefaults(): Record<string, unknown> {
  const defaults = new codec({}).toObject() as unknown as Record<string, unknown>;
  for (const key of RESERVED) {
    delete defaults[key];
  }
  return defaults;
}

interface PresetRow {
  id: string;
  user_id: string;
  preset_id: string;
  tenant_id: string | null;
  data: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

type StoredPreset = Record<string, unknown> & {
  _id: Types.ObjectId;
  user: string;
  presetId: string;
  order?: number;
  updatedAt: Date;
};

function toPreset(row: PresetRow): StoredPreset {
  const preset: StoredPreset = {
    ...row.data,
    _id: new Types.ObjectId(row.id),
    user: row.user_id,
    presetId: row.preset_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    __v: 0,
  };
  if (row.tenant_id != null) {
    preset.tenantId = row.tenant_id;
  }
  return preset;
}

/** The route only ever narrows by presetId; anything else is refused rather than ignored. */
function presetIdFilter(filter: Record<string, unknown>): string | null {
  const keys = Object.keys(filter);
  if (keys.length === 0) {
    return null;
  }
  if (keys.length !== 1 || keys[0] !== 'presetId' || typeof filter.presetId !== 'string') {
    throw new Error('Unsupported preset filter');
  }
  return filter.presetId;
}

const COLUMNS = 'id, user_id, preset_id, tenant_id, data, created_at, updated_at';
const SCOPE = 'user_id = $1 AND ($2::text IS NULL OR tenant_id = $2)';

export function createPostgresPresetMethods(db: SqlExecutor): PresetMethods {
  async function getPresets(user: string, filter: Record<string, unknown> = {}) {
    try {
      const presetId = presetIdFilter(filter);
      const result = await db.query<PresetRow>(
        `SELECT ${COLUMNS} FROM presets WHERE ${SCOPE} AND ($3::text IS NULL OR preset_id = $3)`,
        [user, scopedTenant('Preset.find'), presetId],
      );
      const presets = result.rows.map(toPreset);
      const defaultValue = 10000;
      presets.sort((a, b) => {
        const orderA = a.order !== undefined ? a.order : defaultValue;
        const orderB = b.order !== undefined ? b.order : defaultValue;
        if (orderA !== orderB) {
          return orderA - orderB;
        }
        return new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime();
      });
      return presets as unknown as Awaited<ReturnType<PresetMethods['getPresets']>>;
    } catch (error) {
      logger.error('[getPresets] Error getting presets', error);
      return { message: 'Error retrieving presets' };
    }
  }

  async function savePreset(
    user: string,
    {
      presetId,
      newPresetId,
      defaultPreset,
      ...preset
    }: { presetId?: string; newPresetId?: string; defaultPreset?: boolean; [key: string]: unknown },
  ) {
    try {
      const { user: _unusedUser, ...cleanPreset } = preset;
      const update: Record<string, unknown> = { ...cleanPreset };
      if (preset.tools && Array.isArray(preset.tools)) {
        update.tools = (preset.tools as Array<string | { pluginKey?: string }>)
          .map((tool) => (typeof tool === 'object' && tool?.pluginKey ? tool.pluginKey : tool))
          .filter((toolName) => typeof toolName === 'string');
      }
      const unset: string[] = [];
      if (defaultPreset) {
        update.defaultPreset = defaultPreset;
        update.order = 0;
      } else if (defaultPreset === false) {
        delete update.defaultPreset;
        delete update.order;
        unset.push('defaultPreset', 'order');
      }
      const set = castFields(update);
      const tenant = scopedTenant('Preset.findOneAndUpdate');
      const targetId = newPresetId || presetId;
      if (typeof presetId !== 'string' || typeof targetId !== 'string') {
        throw new Error('presetId is required');
      }

      if (defaultPreset) {
        /** One write demotes every other default of this user. */
        await db.query(
          `UPDATE presets SET data = data - 'defaultPreset' - 'order', updated_at = now()
           WHERE ${SCOPE} AND (data->>'defaultPreset')::boolean IS TRUE AND preset_id <> $3`,
          [user, tenant, presetId],
        );
      }

      const result = await db.query<PresetRow>(
        `WITH updated AS (
           UPDATE presets SET preset_id = $4, data = (data || $5::jsonb) - $6::text[], updated_at = now()
           WHERE id = (SELECT id FROM presets WHERE ${SCOPE} AND preset_id = $3 ORDER BY id LIMIT 1)
           RETURNING ${COLUMNS}
         ), inserted AS (
           INSERT INTO presets (id, user_id, preset_id, tenant_id, data)
           SELECT $7, $1, $4, $8, $9::jsonb WHERE NOT EXISTS (SELECT 1 FROM updated)
           ON CONFLICT (tenant_id, user_id, preset_id)
           DO UPDATE SET data = (presets.data || $5::jsonb) - $6::text[], updated_at = now()
           RETURNING ${COLUMNS}
         )
         SELECT * FROM updated UNION ALL SELECT * FROM inserted`,
        [
          user,
          tenant,
          presetId,
          targetId,
          JSON.stringify(set),
          unset,
          newObjectId(),
          insertTenant('Preset.findOneAndUpdate'),
          JSON.stringify({ ...insertDefaults(), ...set }),
        ],
      );
      return toPreset(result.rows[0]) as unknown as Awaited<
        ReturnType<PresetMethods['savePreset']>
      >;
    } catch (error) {
      logger.error('[savePreset] Error saving preset', error);
      return { message: 'Error saving preset' };
    }
  }

  async function deletePresets(
    user: string,
    filter: Record<string, unknown> = {},
  ): Promise<DeleteResult> {
    const presetId = presetIdFilter(filter);
    const result = await db.query(
      `DELETE FROM presets WHERE ${SCOPE} AND ($3::text IS NULL OR preset_id = $3)`,
      [user, scopedTenant('Preset.deleteMany'), presetId],
    );
    return { acknowledged: true, deletedCount: result.rowCount ?? 0 };
  }

  return { getPresets, savePreset, deletePresets };
}
