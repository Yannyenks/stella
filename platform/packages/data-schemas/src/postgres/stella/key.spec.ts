import type { PostgresDatabase } from '../pool';
import { createPostgresTestDatabase } from '../postgres.helper';
import { describeKeyConformance } from '~/contracts/key';
import { newObjectId } from './common';
import { migrateDomains } from './migrator';

process.env.CREDS_KEY = 'a'.repeat(64);
process.env.CREDS_IV = 'b'.repeat(32);

const postgres = process.env.PG_TEST_URL ? describe : describe.skip;
let db: PostgresDatabase;

postgres('PostgreSQL user keys', () => {
  describeKeyConformance({
    name: 'PostgreSQL 16',
    async setup() {
      /** Imported after CREDS_* are set: the crypto module reads them when first loaded. */
      const { createPostgresKeyMethods, keyMigrations } = await import('./key');
      ({ db } = await createPostgresTestDatabase());
      await migrateDomains(db, keyMigrations);
      return createPostgresKeyMethods(db);
    },
    async teardown() {
      await db?.close();
    },
    async reset() {
      await db.query('TRUNCATE user_keys');
    },
    async storedValue(userId, name) {
      const result = await db.query<{ value: string }>(
        'SELECT value FROM user_keys WHERE user_id = $1 AND name = $2',
        [userId, name],
      );
      return result.rows[0]?.value;
    },
    async count(userId) {
      const result = await db.query<{ count: string }>(
        'SELECT count(*) FROM user_keys WHERE user_id = $1',
        [userId],
      );
      return Number(result.rows[0].count);
    },
    async insertRaw({ userId, name, value }) {
      await db.query('INSERT INTO user_keys (id, user_id, name, value) VALUES ($1, $2, $3, $4)', [
        newObjectId(),
        userId,
        name,
        value,
      ]);
    },
    async expire(userId, name) {
      await db.query("UPDATE user_keys SET expires_at = 'epoch' WHERE user_id = $1 AND name = $2", [
        userId,
        name,
      ]);
    },
  });
});
