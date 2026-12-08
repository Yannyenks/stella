import fs from 'node:fs';
import pg from 'pg';
import { createBilling } from '../src/billing.mjs';

/** Base de test dédiée (stella_cloud_test), vidée à chaque suite. */
export async function freshBilling() {
  let url = process.env.STELLA_CLOUD_TEST_DB;
  if (!url) {
    const base = fs.readFileSync(new URL('../../.runtime/pg-url.txt', import.meta.url), 'utf8').trim();
    const admin = new pg.Client({ connectionString: base });
    await admin.connect();
    const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'stella_cloud_test'");
    if (!rowCount) await admin.query('CREATE DATABASE stella_cloud_test').catch(() => undefined);
    await admin.end();
    url = base.replace(/\/[^/?]+(\?|$)/, '/stella_cloud_test$1');
  }
  const reset = new pg.Client({ connectionString: url });
  await reset.connect();
  await reset.query('DROP TABLE IF EXISTS payments, usage_events, reservations, credit_entries, api_tokens, accounts CASCADE');
  await reset.end();
  const billing = createBilling(url);
  await billing.migrate();
  return billing;
}
