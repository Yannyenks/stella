import { STELLA_PERSISTENCE_DOMAINS } from 'librechat-data-provider';
import { STELLA_POSTGRES_DOMAINS, stellaDomainMethodNames } from '@librechat/data-schemas';
import type { StellaPostgresBackend, StellaPostgresDomain } from '@librechat/data-schemas';
import { createStellaPersistence } from './stellaPersistence';

describe('STELLA domain registry', () => {
  it('accepts in configuration exactly the domains the storage layer implements', () => {
    expect([...STELLA_PERSISTENCE_DOMAINS].sort()).toEqual([...STELLA_POSTGRES_DOMAINS].sort());
  });
  it('lists the methods each domain overrides', () => {
    expect(stellaDomainMethodNames('banner')).toEqual(['getBanner']);
    expect(stellaDomainMethodNames('memory')).toContain('getFormattedMemories');
  });
});

const postgresConfig = { connectionStringEnv: 'STELLA_PG' };

function setup(options: { failInit?: boolean } = {}) {
  const mongo = {
    getBanner: jest.fn(async () => 'mongo banner'),
    setMemory: jest.fn(async () => ({ ok: true, engine: 'mongo' })),
    unrelated: jest.fn(() => 'untouched'),
  };
  const backend: StellaPostgresBackend = {
    methods: {
      setMemory: jest.fn(async () => ({ ok: true, engine: 'postgres' })) as never,
    },
    initialize: jest.fn(async () => {
      if (options.failInit) {
        throw new Error('schema drift');
      }
    }),
    close: jest.fn(async () => undefined),
  };
  const createBackend = jest.fn(() => backend);
  const runtime = createStellaPersistence(
    mongo,
    { STELLA_PG: 'postgresql://localhost/stella' },
    {
      domains: ['banner', 'memory'] as StellaPostgresDomain[],
      methodNames: (domain) => (domain === 'banner' ? ['getBanner'] : ['setMemory']),
      createBackend,
    },
  );
  return { mongo, backend, createBackend, runtime };
}

describe('createStellaPersistence', () => {
  it('serves every domain from MongoDB when none is configured', async () => {
    const { runtime, createBackend } = setup();
    await runtime.initialize({ favorites: 'mongo' });

    await expect(runtime.methods.setMemory()).resolves.toEqual({ ok: true, engine: 'mongo' });
    expect(createBackend).not.toHaveBeenCalled();
    expect(runtime.postgresDomains()).toEqual([]);
  });

  it('routes only the configured domains to PostgreSQL', async () => {
    const { runtime, createBackend, mongo } = setup();
    await runtime.initialize({ postgres: postgresConfig, stella: { domains: ['memory'] } });

    await expect(runtime.methods.setMemory()).resolves.toEqual({ ok: true, engine: 'postgres' });
    await expect(runtime.methods.getBanner()).resolves.toBe('mongo banner');
    expect(runtime.methods.unrelated()).toBe('untouched');
    expect(mongo.setMemory).not.toHaveBeenCalled();
    expect(createBackend).toHaveBeenCalledWith(
      expect.objectContaining({ connectionString: 'postgresql://localhost/stella', migrate: true }),
      ['memory'],
    );
    expect(runtime.postgresDomains()).toEqual(['memory']);
  });

  it('keeps references captured before initialization pointing at the selected engine', async () => {
    const { runtime } = setup();
    const captured = runtime.methods.setMemory;
    await expect(captured()).resolves.toEqual({ ok: true, engine: 'mongo' });

    await runtime.initialize({ postgres: postgresConfig, stella: { domains: ['memory'] } });
    await expect(captured()).resolves.toEqual({ ok: true, engine: 'postgres' });
  });

  it('rejects a PostgreSQL domain without connection settings', async () => {
    const { runtime } = setup();
    await expect(runtime.initialize({ stella: { domains: ['memory'] } })).rejects.toThrow(
      'Invalid persistence configuration',
    );
  });

  it('rejects a missing connection environment variable', async () => {
    const { runtime } = setup();
    await expect(
      runtime.initialize({
        postgres: { connectionStringEnv: 'MISSING_VAR' },
        stella: { domains: ['memory'] },
      }),
    ).rejects.toThrow('PostgreSQL connection environment variable is missing');
  });

  it('fails startup and releases the pool when the schema check fails', async () => {
    const { runtime, backend } = setup({ failInit: true });
    await expect(
      runtime.initialize({ postgres: postgresConfig, stella: { domains: ['memory'] } }),
    ).rejects.toThrow('STELLA PostgreSQL initialization failed: schema drift');
    expect(backend.close).toHaveBeenCalled();
    await expect(runtime.methods.setMemory()).resolves.toEqual({ ok: true, engine: 'mongo' });
  });

  it('closes the backend and refuses re-initialization after close', async () => {
    const { runtime, backend } = setup();
    await runtime.initialize({ postgres: postgresConfig, stella: { domains: ['memory'] } });
    await runtime.close();

    expect(backend.close).toHaveBeenCalledTimes(1);
    await expect(runtime.initialize({})).rejects.toThrow('STELLA persistence is closed');
  });

  it('refuses a domain whose method the application does not define', () => {
    expect(() =>
      createStellaPersistence(
        {},
        {},
        {
          domains: ['memory'] as StellaPostgresDomain[],
          methodNames: () => ['setMemory'],
          createBackend: jest.fn(),
        },
      ),
    ).toThrow('STELLA domain memory overrides unknown method setMemory');
  });
});
