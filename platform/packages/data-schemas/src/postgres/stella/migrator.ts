import { createHash } from 'node:crypto';
import type { PostgresDatabase, SqlExecutor } from '../pool';

/** One forward-only schema step owned by a single storage domain. */
export interface DomainMigration {
  domain: string;
  version: number;
  sql: string;
}

const LEDGER = `CREATE TABLE IF NOT EXISTS stella_schema_migrations (
  domain text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (domain, version)
)`;

/** Distinct from the favorites lock key so both runners can share one database. */
const LOCK_KEY = 51_734_201;

function checksum(sql: string): string {
  return createHash('sha256').update(sql).digest('hex');
}

function validate(migrations: readonly DomainMigration[]): void {
  const seen = new Map<string, number>();
  for (const migration of migrations) {
    if (!/^[a-z][a-z0-9_]*$/.test(migration.domain)) {
      throw new Error(`Invalid migration domain: ${migration.domain}`);
    }
    const previous = seen.get(migration.domain) ?? 0;
    if (migration.version !== previous + 1) {
      throw new Error(
        `Migrations for ${migration.domain} must be contiguous; expected version ${previous + 1}`,
      );
    }
    seen.set(migration.domain, migration.version);
  }
}

async function applied(sql: SqlExecutor): Promise<Map<string, string>> {
  const result = await sql.query<{ domain: string; version: number; checksum: string }>(
    'SELECT domain, version, checksum FROM stella_schema_migrations',
  );
  return new Map(result.rows.map((row) => [`${row.domain}@${row.version}`, row.checksum]));
}

/**
 * Applies pending migrations in one transaction under an advisory lock, so concurrent
 * processes starting together cannot interleave DDL. An edited, already-applied
 * migration is rejected instead of silently diverging from the deployed schema.
 */
export async function migrateDomains(
  db: PostgresDatabase,
  migrations: readonly DomainMigration[],
): Promise<string[]> {
  validate(migrations);
  return db.transaction(async (sql) => {
    await sql.query('SELECT pg_advisory_xact_lock($1, hashtext(current_schema()))', [LOCK_KEY]);
    await sql.query(LEDGER);
    const done = await applied(sql);
    const ran: string[] = [];
    for (const migration of migrations) {
      const id = `${migration.domain}@${migration.version}`;
      const expected = checksum(migration.sql);
      const recorded = done.get(id);
      if (recorded != null) {
        if (recorded !== expected) {
          throw new Error(`Applied migration ${id} was modified`);
        }
        continue;
      }
      await sql.query(migration.sql);
      await sql.query(
        'INSERT INTO stella_schema_migrations (domain, version, checksum) VALUES ($1, $2, $3)',
        [migration.domain, migration.version, expected],
      );
      ran.push(id);
    }
    return ran;
  });
}

/** Read-only startup check: refuses to serve on a missing or drifted schema. */
export async function assertDomainsReady(
  db: PostgresDatabase,
  migrations: readonly DomainMigration[],
): Promise<void> {
  validate(migrations);
  const exists = await db.query<{ present: boolean }>(
    "SELECT to_regclass('stella_schema_migrations') IS NOT NULL AS present",
  );
  if (!exists.rows[0]?.present) {
    throw new Error('PostgreSQL schema is not migrated');
  }
  const done = await applied(db);
  for (const migration of migrations) {
    const id = `${migration.domain}@${migration.version}`;
    const recorded = done.get(id);
    if (recorded == null) {
      throw new Error(`PostgreSQL migration ${id} is pending`);
    }
    if (recorded !== checksum(migration.sql)) {
      throw new Error(`Applied migration ${id} was modified`);
    }
  }
}
