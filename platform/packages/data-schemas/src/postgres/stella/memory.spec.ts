import type { PostgresDatabase } from '../pool';
import { createPostgresTestDatabase } from '../postgres.helper';
import { describeMemoryConformance } from '~/contracts/memory';
import { createPostgresMemoryMethods, memoryMigrations } from './memory';
import { newObjectId } from './common';
import { migrateDomains } from './migrator';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const postgres = process.env.PG_TEST_URL ? describe : describe.skip;
let db: PostgresDatabase;
let failRead = false;

postgres('PostgreSQL memory', () => {
  describeMemoryConformance({
    name: 'PostgreSQL 16',
    atomicUpsert: true,
    async setup() {
      ({ db } = await createPostgresTestDatabase());
      await migrateDomains(db, memoryMigrations);
      return createPostgresMemoryMethods({
        query(text, values) {
          if (failRead && /^\s*SELECT/i.test(text)) {
            failRead = false;
            return Promise.reject(new Error('simulated memory read failure'));
          }
          return db.query(text, values);
        },
      });
    },
    async teardown() {
      await db?.close();
    },
    async reset() {
      failRead = false;
      await db.query('TRUNCATE memory_entries');
    },
    async count({ userId, agentId }) {
      const result = await db.query<{ count: string }>(
        'SELECT count(*) FROM memory_entries WHERE user_id = $1 AND ($2::text IS NULL OR agent_id = $2)',
        [userId, agentId ?? null],
      );
      return Number(result.rows[0].count);
    },
    async stored({ userId, key }) {
      const result = await db.query<{ value: string; tokenCount: number }>(
        'SELECT value, token_count AS "tokenCount" FROM memory_entries WHERE user_id = $1 AND key = $2',
        [userId, key],
      );
      return result.rows;
    },
    async insertLegacy({ userId, key, value, tokenCount }) {
      await db.query(
        'INSERT INTO memory_entries (id, user_id, key, value, token_count) VALUES ($1, $2, $3, $4, $5)',
        [newObjectId(), userId, key, value, tokenCount],
      );
    },
    failNextRead() {
      failRead = true;
    },
  });
});
