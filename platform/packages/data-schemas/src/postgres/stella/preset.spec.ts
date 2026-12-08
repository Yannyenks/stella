import type { PostgresDatabase } from '../pool';
import { createPostgresTestDatabase } from '../postgres.helper';
import { describePresetConformance } from '~/contracts/preset';
import { createPostgresPresetMethods, presetMigrations } from './preset';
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

postgres('PostgreSQL presets', () => {
  describePresetConformance({
    name: 'PostgreSQL 16',
    async setup() {
      ({ db } = await createPostgresTestDatabase());
      await migrateDomains(db, presetMigrations);
      return createPostgresPresetMethods(db);
    },
    async teardown() {
      await db?.close();
    },
    async reset() {
      await db.query('TRUNCATE presets');
    },
    async seed(presets) {
      for (const { user, presetId, ...data } of presets) {
        await db.query(
          'INSERT INTO presets (id, user_id, preset_id, data) VALUES ($1, $2, $3, $4::jsonb)',
          [newObjectId(), user, presetId, JSON.stringify(data)],
        );
      }
    },
    async defaultsFor(owner) {
      const result = await db.query<{ preset_id: string }>(
        `SELECT preset_id FROM presets
         WHERE user_id = $1 AND (data->>'defaultPreset')::boolean IS TRUE ORDER BY preset_id`,
        [owner],
      );
      return result.rows.map((row) => row.preset_id);
    },
  });
});
