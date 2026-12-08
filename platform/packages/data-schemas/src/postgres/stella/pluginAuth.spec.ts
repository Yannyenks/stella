import type { PostgresDatabase } from '../pool';
import { createPostgresTestDatabase } from '../postgres.helper';
import { describePluginAuthConformance } from '~/contracts/pluginAuth';
import { createPostgresPluginAuthMethods, pluginAuthMigrations } from './pluginAuth';
import { migrateDomains } from './migrator';

const postgres = process.env.PG_TEST_URL ? describe : describe.skip;
let db: PostgresDatabase;

postgres('PostgreSQL plugin auth', () => {
  describePluginAuthConformance({
    name: 'PostgreSQL 16',
    atomicUpsert: true,
    async setup() {
      ({ db } = await createPostgresTestDatabase());
      await migrateDomains(db, pluginAuthMigrations);
      return createPostgresPluginAuthMethods(db);
    },
    async teardown() {
      await db?.close();
    },
    async reset() {
      await db.query('TRUNCATE plugin_auths');
    },
    async count({ userId, pluginKey, authField }) {
      const result = await db.query<{ count: string }>(
        `SELECT count(*) FROM plugin_auths WHERE user_id = $1
         AND ($2::text IS NULL OR plugin_key = $2) AND ($3::text IS NULL OR auth_field = $3)`,
        [userId, pluginKey ?? null, authField ?? null],
      );
      return Number(result.rows[0].count);
    },
  });
});
