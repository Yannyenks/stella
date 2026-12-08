import type { BannerMethods } from '~/methods/banner';
import type { KeyMethods } from '~/methods/key';
import type { MemoryMethods } from '~/methods/memory';
import type { PluginAuthMethods } from '~/methods/pluginAuth';
import type { PresetMethods } from '~/methods/preset';
import type { PostgresDatabase, PostgresOptions, SqlExecutor } from '../pool';
import type { DomainMigration } from './migrator';
import { createPostgresBannerMethods, bannerMigrations } from './banner';
import { createPostgresMemoryMethods, memoryMigrations } from './memory';
import { createPostgresKeyMethods, keyMigrations } from './key';
import { createPostgresPluginAuthMethods, pluginAuthMigrations } from './pluginAuth';
import { createPostgresPresetMethods, presetMigrations } from './preset';
import { assertDomainsReady, migrateDomains } from './migrator';
import { createPostgresDatabase } from '../pool';

export * from './common';
export * from './migrator';
export * from './banner';
export * from './memory';
export * from './key';
export * from './pluginAuth';
export * from './preset';

/** Every domain STELLA can serve from PostgreSQL, keyed by its `persistence` config name. */
interface DomainMethods {
  banner: BannerMethods;
  memory: MemoryMethods;
  key: KeyMethods;
  pluginAuth: PluginAuthMethods;
  preset: PresetMethods;
}

export type StellaPostgresDomain = keyof DomainMethods;

const registry: {
  [K in StellaPostgresDomain]: {
    migrations: DomainMigration[];
    create: (db: SqlExecutor) => DomainMethods[K];
  };
} = {
  banner: { migrations: bannerMigrations, create: createPostgresBannerMethods },
  memory: { migrations: memoryMigrations, create: createPostgresMemoryMethods },
  key: { migrations: keyMigrations, create: createPostgresKeyMethods },
  pluginAuth: { migrations: pluginAuthMigrations, create: createPostgresPluginAuthMethods },
  preset: { migrations: presetMigrations, create: createPostgresPresetMethods },
};

export const STELLA_POSTGRES_DOMAINS = Object.keys(registry) as StellaPostgresDomain[];

export type StellaDomainOverrides = Partial<
  BannerMethods & MemoryMethods & KeyMethods & PluginAuthMethods & PresetMethods
>;

export interface StellaPostgresBackend {
  /** Methods to spread over the Mongo `createMethods` result for the selected domains. */
  methods: StellaDomainOverrides;
  initialize(): Promise<void>;
  close(): Promise<void>;
}

export function domainMigrations(domains: readonly StellaPostgresDomain[]): DomainMigration[] {
  return domains.flatMap((domain) => registry[domain].migrations);
}

export function createStellaDomainMethods(
  db: SqlExecutor,
  domains: readonly StellaPostgresDomain[],
): StellaDomainOverrides {
  return Object.assign({}, ...domains.map((domain) => registry[domain].create(db)));
}

const unusedExecutor: SqlExecutor = {
  query: () => Promise.reject(new Error('Method names only; this executor never runs')),
};

/** The method names a domain overrides, known before any connection exists. */
export function stellaDomainMethodNames(domain: StellaPostgresDomain): string[] {
  return Object.keys(registry[domain].create(unusedExecutor));
}

export interface StellaPostgresBackendOptions extends PostgresOptions {
  /** Apply pending migrations at startup; otherwise only verify the deployed schema. */
  migrate: boolean;
}

export function createStellaPostgresBackend(
  options: StellaPostgresBackendOptions,
  domains: readonly StellaPostgresDomain[],
  createDatabase: (options: PostgresOptions) => PostgresDatabase = createPostgresDatabase,
): StellaPostgresBackend {
  const db = createDatabase(options);
  const migrations = domainMigrations(domains);
  return {
    methods: createStellaDomainMethods(db, domains),
    async initialize() {
      if (options.migrate) {
        await migrateDomains(db, migrations);
      }
      await assertDomainsReady(db, migrations);
    },
    close: () => db.close(),
  };
}
