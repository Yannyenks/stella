import { persistenceConfigSchema } from 'librechat-data-provider';
import type {
  StellaPostgresDomain,
  StellaPostgresBackend,
  StellaPostgresBackendOptions,
} from '@librechat/data-schemas';

type AnyMethod = (...args: never[]) => unknown;

export interface StellaPersistenceRuntime<M extends Record<string, unknown>> {
  /** The application's method table, with STELLA domains delegating to the selected engine. */
  methods: M;
  /** Domains currently served by PostgreSQL. */
  postgresDomains(): readonly StellaPostgresDomain[];
  initialize(config: unknown): Promise<void>;
  close(): Promise<void>;
}

export interface StellaPersistenceDependencies {
  domains: readonly StellaPostgresDomain[];
  methodNames(domain: StellaPostgresDomain): string[];
  createBackend(
    options: StellaPostgresBackendOptions,
    domains: readonly StellaPostgresDomain[],
  ): StellaPostgresBackend;
}

/**
 * Wraps every method a STELLA domain owns so route modules can capture references at load
 * time while storage is chosen once at boot. Until `initialize` selects PostgreSQL, calls go
 * to MongoDB, which is the default engine, so code paths that never boot the server (scripts,
 * tests) keep working unchanged. No request ever chooses its storage engine.
 */
export function createStellaPersistence<M extends Record<string, unknown>>(
  mongo: M,
  env: NodeJS.ProcessEnv,
  dependencies: StellaPersistenceDependencies,
): StellaPersistenceRuntime<M> {
  let overrides: Record<string, unknown> = {};
  let selected: StellaPostgresDomain[] = [];
  let backend: StellaPostgresBackend | undefined;
  let initialization: Promise<void> | undefined;
  let shutdown: Promise<void> | undefined;
  let closed = false;

  const methods: Record<string, unknown> = { ...mongo };
  for (const domain of dependencies.domains) {
    for (const name of dependencies.methodNames(domain)) {
      const fallback = mongo[name];
      if (typeof fallback !== 'function') {
        throw new Error(`STELLA domain ${domain} overrides unknown method ${name}`);
      }
      methods[name] = (...args: never[]) => {
        const target = (overrides[name] ?? fallback) as AnyMethod;
        return target(...args);
      };
    }
  }

  return {
    methods: methods as M,
    postgresDomains: () => selected,
    initialize(config) {
      if (closed) {
        return Promise.reject(new Error('STELLA persistence is closed'));
      }
      initialization ??= (async () => {
        const parsed = persistenceConfigSchema.safeParse(config);
        if (!parsed.success) {
          throw new Error('Invalid persistence configuration');
        }
        const domains = [...new Set(parsed.data.stella?.domains ?? [])];
        if (domains.length === 0) {
          return;
        }
        const options = parsed.data.postgres;
        const connectionString = options && env[options.connectionStringEnv];
        if (!options || !connectionString) {
          throw new Error('PostgreSQL connection environment variable is missing');
        }
        const candidate = dependencies.createBackend(
          { ...options, connectionString, migrate: parsed.data.stella?.migrate ?? true },
          domains,
        );
        backend = candidate;
        try {
          await candidate.initialize();
        } catch (error) {
          await candidate.close().catch(() => undefined);
          backend = undefined;
          throw new Error(
            `STELLA PostgreSQL initialization failed: ${error instanceof Error ? error.message : 'unknown error'}`,
          );
        }
        if (closed) {
          throw new Error('STELLA persistence is closed');
        }
        overrides = { ...candidate.methods };
        selected = domains;
      })();
      return initialization;
    },
    close() {
      closed = true;
      shutdown ??= (async () => {
        await initialization?.catch(() => undefined);
        overrides = {};
        selected = [];
        await backend?.close();
      })();
      return shutdown;
    },
  };
}
