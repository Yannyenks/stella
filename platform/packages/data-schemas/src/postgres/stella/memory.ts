import { Types } from 'mongoose';
import type { MemoryMethods } from '~/methods/memory';
import type { DomainMigration } from './migrator';
import type { SqlExecutor } from '../pool';
import type * as t from '~/types';
import {
  errorMessage,
  insertTenant,
  isObjectId,
  newObjectId,
  scopedTenant,
  toIdString,
} from './common';
import { isValidMemoryKey } from '~/schema/memory';
import logger from '~/config/winston';

/**
 * `NULLS NOT DISTINCT` makes the personal pool (agent_id NULL) and tenantless rows
 * single-valued per key, which is what the Mongo upserts rely on but never enforced.
 */
export const memoryMigrations: DomainMigration[] = [
  {
    domain: 'memory',
    version: 1,
    sql: `CREATE TABLE memory_entries (
      id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{24}$'),
      user_id text NOT NULL,
      key text NOT NULL,
      value text NOT NULL,
      agent_id text,
      token_count integer NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now(),
      tenant_id text
    );
    CREATE UNIQUE INDEX memory_entries_partition_key
      ON memory_entries (tenant_id, user_id, agent_id, key) NULLS NOT DISTINCT;
    CREATE INDEX memory_entries_user ON memory_entries (user_id, id);`,
  },
];

interface MemoryRow {
  id: string;
  user_id: string;
  key: string;
  value: string;
  agent_id: string | null;
  token_count: number;
  updated_at: Date;
  tenant_id: string | null;
}

const COLUMNS = 'id, user_id, key, value, agent_id, token_count, updated_at, tenant_id';

function toLean(row: MemoryRow): t.IMemoryEntryLean {
  const entry: t.IMemoryEntryLean & { tenantId?: string } = {
    _id: new Types.ObjectId(row.id),
    userId: new Types.ObjectId(row.user_id),
    key: row.key,
    value: row.value,
    tokenCount: row.token_count,
    updated_at: row.updated_at,
  };
  if (row.agent_id != null) {
    entry.agentId = row.agent_id;
  }
  if (row.tenant_id != null) {
    entry.tenantId = row.tenant_id;
  }
  return entry;
}

/** Same partition rule as Mongo: an omitted agentId selects the shared personal pool. */
const PARTITION =
  'user_id = $1 AND agent_id IS NOT DISTINCT FROM $2 AND ($3::text IS NULL OR tenant_id = $3)';

export function createPostgresMemoryMethods(db: SqlExecutor): MemoryMethods {
  async function createMemory({
    userId,
    key,
    value,
    tokenCount = 0,
    agentId,
  }: t.SetMemoryParams): Promise<t.MemoryResult> {
    try {
      if (key?.toLowerCase() === 'nothing') {
        return { ok: false };
      }
      const scope = scopedTenant('MemoryEntry.createMemory');
      /** Insert-only: an existing row in the partition is never overwritten. */
      const result = await db.query(
        `INSERT INTO memory_entries (id, user_id, key, value, agent_id, token_count, updated_at, tenant_id)
         SELECT $4, $1, $5, $6, $2, $7, now(), $8
         WHERE NOT EXISTS (SELECT 1 FROM memory_entries WHERE ${PARTITION} AND key = $5)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [
          toIdString(userId),
          agentId ?? null,
          scope,
          newObjectId(),
          key,
          value,
          tokenCount,
          insertTenant('MemoryEntry.createMemory'),
        ],
      );
      if (!result.rowCount) {
        throw new Error('Memory with this key already exists');
      }
      return { ok: true };
    } catch (error) {
      throw new Error(`Failed to create memory: ${errorMessage(error)}`);
    }
  }

  async function setMemory({
    userId,
    key,
    value,
    tokenCount = 0,
    agentId,
  }: t.SetMemoryParams): Promise<t.MemoryResult> {
    try {
      if (key?.toLowerCase() === 'nothing') {
        return { ok: false };
      }
      const scope = scopedTenant('MemoryEntry.setMemory');
      /** Update in place when the partition already holds the key, otherwise insert; the
       *  unique index turns a concurrent insert race into an update instead of a duplicate. */
      await db.query(
        `WITH updated AS (
           UPDATE memory_entries SET value = $6, token_count = $7, updated_at = now()
           WHERE id = (SELECT id FROM memory_entries WHERE ${PARTITION} AND key = $5 ORDER BY id LIMIT 1)
           RETURNING id
         )
         INSERT INTO memory_entries (id, user_id, key, value, agent_id, token_count, updated_at, tenant_id)
         SELECT $4, $1, $5, $6, $2, $7, now(), $8
         WHERE NOT EXISTS (SELECT 1 FROM updated)
         ON CONFLICT (tenant_id, user_id, agent_id, key)
         DO UPDATE SET value = EXCLUDED.value, token_count = EXCLUDED.token_count, updated_at = now()`,
        [
          toIdString(userId),
          agentId ?? null,
          scope,
          newObjectId(),
          key,
          value,
          tokenCount,
          insertTenant('MemoryEntry.setMemory'),
        ],
      );
      return { ok: true };
    } catch (error) {
      throw new Error(`Failed to set memory: ${errorMessage(error)}`);
    }
  }

  async function deleteMemory({
    userId,
    key,
    agentId,
  }: t.DeleteMemoryParams): Promise<t.MemoryResult> {
    try {
      const result = await db.query(
        `DELETE FROM memory_entries
         WHERE id = (SELECT id FROM memory_entries WHERE ${PARTITION} AND key = $4 ORDER BY id LIMIT 1)`,
        [toIdString(userId), agentId ?? null, scopedTenant('MemoryEntry.deleteMemory'), key],
      );
      return { ok: !!result.rowCount };
    } catch (error) {
      throw new Error(`Failed to delete memory: ${errorMessage(error)}`);
    }
  }

  async function setMemoryById({
    userId,
    id,
    key,
    value,
    tokenCount = 0,
    agentId,
  }: t.SetMemoryByIdParams): Promise<t.SetMemoryByIdResult> {
    try {
      if (!isObjectId(id?.toLowerCase()) || key?.toLowerCase() === 'nothing') {
        return { ok: false };
      }
      /** Mirrors the schema validators Mongoose runs on this update (`runValidators: true`). */
      if (key != null && !isValidMemoryKey(key)) {
        throw new Error('Key must only contain lowercase letters and underscores');
      }
      if (!value) {
        throw new Error('Path `value` is required.');
      }
      const params = [
        toIdString(userId),
        agentId ?? null,
        scopedTenant('MemoryEntry.setMemoryById'),
        id.toLowerCase(),
      ];
      const existing = await db.query<MemoryRow>(
        `SELECT ${COLUMNS} FROM memory_entries WHERE ${PARTITION} AND id = $4`,
        params,
      );
      const current = existing.rows[0];
      if (!current) {
        return { ok: false };
      }
      if (key != null && key !== current.key) {
        const duplicate = await db.query(
          `SELECT 1 FROM memory_entries WHERE ${PARTITION} AND key = $5 AND id <> $4 LIMIT 1`,
          [...params, key],
        );
        if (duplicate.rowCount) {
          return { ok: false, conflict: true };
        }
      }
      const updated = await db.query<MemoryRow>(
        `UPDATE memory_entries SET key = $5, value = $6, token_count = $7, updated_at = now()
         WHERE ${PARTITION} AND id = $4
         RETURNING ${COLUMNS}`,
        [...params, key ?? current.key, value, tokenCount],
      );
      const row = updated.rows[0];
      return row ? { ok: true, memory: toLean(row) } : { ok: false };
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        return { ok: false, conflict: true };
      }
      throw new Error(`Failed to update memory: ${errorMessage(error)}`);
    }
  }

  async function deleteMemoryById({
    userId,
    id,
    agentId,
  }: t.MemoryByIdParams): Promise<t.MemoryResult> {
    try {
      if (!isObjectId(id?.toLowerCase())) {
        return { ok: false };
      }
      const result = await db.query(`DELETE FROM memory_entries WHERE ${PARTITION} AND id = $4`, [
        toIdString(userId),
        agentId ?? null,
        scopedTenant('MemoryEntry.deleteMemoryById'),
        id.toLowerCase(),
      ]);
      return { ok: !!result.rowCount };
    } catch (error) {
      throw new Error(`Failed to delete memory: ${errorMessage(error)}`);
    }
  }

  async function getAllUserMemories(
    userId: string | Types.ObjectId,
  ): Promise<t.IMemoryEntryLean[]> {
    try {
      const result = await db.query<MemoryRow>(
        `SELECT ${COLUMNS} FROM memory_entries
         WHERE user_id = $1 AND ($2::text IS NULL OR tenant_id = $2) ORDER BY id`,
        [toIdString(userId), scopedTenant('MemoryEntry.getAllUserMemories')],
      );
      return result.rows.map(toLean);
    } catch (error) {
      throw new Error(`Failed to get all memories: ${errorMessage(error)}`);
    }
  }

  async function getUserMemories({
    userId,
    agentId,
  }: t.GetUserMemoriesParams): Promise<t.IMemoryEntryLean[]> {
    try {
      const result = await db.query<MemoryRow>(
        `SELECT ${COLUMNS} FROM memory_entries WHERE ${PARTITION} ORDER BY id`,
        [toIdString(userId), agentId ?? null, scopedTenant('MemoryEntry.getUserMemories')],
      );
      return result.rows.map(toLean);
    } catch (error) {
      throw new Error(`Failed to get memories: ${errorMessage(error)}`);
    }
  }

  async function getFormattedMemories({
    userId,
    agentId,
  }: t.GetFormattedMemoriesParams): Promise<t.FormattedMemoriesResult> {
    try {
      const memories = await getUserMemories({ userId, agentId });
      if (memories.length === 0) {
        return { withKeys: '', withoutKeys: '', totalTokens: 0, tokenCountsByKey: new Map() };
      }
      const sorted = memories.sort(
        (a, b) => new Date(a.updated_at!).getTime() - new Date(b.updated_at!).getTime(),
      );
      const tokenCountsByKey = new Map<string, number>();
      let totalTokens = 0;
      for (const memory of sorted) {
        const tokenCount = memory.tokenCount || 0;
        totalTokens += tokenCount;
        tokenCountsByKey.set(memory.key, tokenCount);
      }
      const date = (memory: t.IMemoryEntryLean) =>
        new Date(memory.updated_at!).toISOString().split('T')[0];
      const withKeys = sorted
        .map((memory, index) => {
          const tokenInfo = memory.tokenCount ? ` [${memory.tokenCount} tokens]` : '';
          return `${index + 1}. [${date(memory)}]. ["key": "${memory.key}"]${tokenInfo}. ["value": "${memory.value}"]`;
        })
        .join('\n\n');
      const withoutKeys = sorted
        .map((memory, index) => `${index + 1}. [${date(memory)}]. ${memory.value}`)
        .join('\n\n');
      return { withKeys, withoutKeys, totalTokens, tokenCountsByKey };
    } catch (error) {
      logger.error('Failed to get formatted memories:', error);
      return {
        withKeys: undefined,
        withoutKeys: undefined,
        totalTokens: 0,
        tokenCountsByKey: new Map<string, number>(),
        readFailed: true,
      };
    }
  }

  async function deleteAllUserMemories(userId: string | Types.ObjectId): Promise<number> {
    try {
      const result = await db.query(
        'DELETE FROM memory_entries WHERE user_id = $1 AND ($2::text IS NULL OR tenant_id = $2)',
        [toIdString(userId), scopedTenant('MemoryEntry.deleteAllUserMemories')],
      );
      return result.rowCount ?? 0;
    } catch (error) {
      throw new Error(`Failed to delete all user memories: ${errorMessage(error)}`);
    }
  }

  return {
    setMemory,
    createMemory,
    deleteMemory,
    setMemoryById,
    deleteMemoryById,
    getAllUserMemories,
    getUserMemories,
    getFormattedMemories,
    deleteAllUserMemories,
  };
}
