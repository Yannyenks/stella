/* eslint-disable jest/no-export -- Shared behavioral suite, invoked by each engine's spec. */
import { Types } from 'mongoose';
import type { PluginAuthMethods } from '~/methods/pluginAuth';
import { tenantStorage } from '~/config/tenantContext';

export interface PluginAuthHarness {
  readonly name: string;
  /** Whether racing upserts are guaranteed to leave one credential (unique index in PostgreSQL). */
  readonly atomicUpsert: boolean;
  setup(): Promise<PluginAuthMethods>;
  teardown(): Promise<void>;
  reset(): Promise<void>;
  count(filter: { userId: string; pluginKey?: string; authField?: string }): Promise<number>;
}

export function describePluginAuthConformance(harness: PluginAuthHarness): void {
  describe(`plugin auth contract: ${harness.name}`, () => {
    let methods: PluginAuthMethods;
    const userId = new Types.ObjectId().toString();
    const otherUserId = new Types.ObjectId().toString();
    const key = { userId, pluginKey: 'web_search', authField: 'API_KEY' };

    beforeAll(async () => {
      methods = await harness.setup();
    });
    afterAll(() => harness.teardown());
    beforeEach(() => harness.reset());

    it('creates the credential when missing and returns it', async () => {
      const created = await methods.updatePluginAuth({ ...key, value: 'first' });

      expect(created).toMatchObject({ ...key, value: 'first' });
      expect(await harness.count(key)).toBe(1);
    });

    it('updates the existing credential in place instead of inserting another', async () => {
      const created = await methods.updatePluginAuth({ ...key, value: 'first' });
      const updated = await methods.updatePluginAuth({ ...key, value: 'second' });

      expect(updated?._id?.toString()).toBe(created?._id?.toString());
      expect(updated?.value).toBe('second');
      expect(await harness.count(key)).toBe(1);
    });

    if (harness.atomicUpsert) {
      it('keeps one credential when concurrent writers race', async () => {
        await Promise.all(
          Array.from({ length: 6 }, (_, index) =>
            methods.updatePluginAuth({ ...key, value: `v${index}` }),
          ),
        );
        expect(await harness.count(key)).toBe(1);
      });
    }

    it('finds one field with or without its plugin key', async () => {
      await methods.updatePluginAuth({ ...key, value: 'secret' });

      await expect(methods.findOnePluginAuth(key)).resolves.toMatchObject({ value: 'secret' });
      await expect(
        methods.findOnePluginAuth({ userId, authField: 'API_KEY' }),
      ).resolves.toMatchObject({ value: 'secret' });
      await expect(
        methods.findOnePluginAuth({ userId, authField: 'API_KEY', pluginKey: 'other' }),
      ).resolves.toBeNull();
      await expect(
        methods.findOnePluginAuth({ userId: otherUserId, authField: 'API_KEY' }),
      ).resolves.toBeNull();
    });

    it('finds the credentials of several plugins at once', async () => {
      await methods.updatePluginAuth({ ...key, value: 'a' });
      await methods.updatePluginAuth({ ...key, pluginKey: 'dalle', value: 'b' });
      await methods.updatePluginAuth({ ...key, pluginKey: 'wolfram', value: 'c' });

      const found = await methods.findPluginAuthsByKeys({
        userId,
        pluginKeys: ['web_search', 'dalle'],
      });
      expect(found.map((auth) => auth.value).sort()).toEqual(['a', 'b']);
      await expect(methods.findPluginAuthsByKeys({ userId, pluginKeys: [] })).resolves.toEqual([]);
    });

    it('deletes one field, one plugin, or everything for a user', async () => {
      await methods.updatePluginAuth({ ...key, value: 'a' });
      await methods.updatePluginAuth({ ...key, authField: 'BASE_URL', value: 'b' });
      await methods.updatePluginAuth({
        ...key,
        pluginKey: 'dalle',
        authField: 'DALLE_KEY',
        value: 'c',
      });
      await methods.updatePluginAuth({ ...key, userId: otherUserId, value: 'd' });

      await expect(
        methods.deletePluginAuth({ userId, authField: 'BASE_URL' }),
      ).resolves.toMatchObject({
        deletedCount: 1,
      });
      await expect(
        methods.deletePluginAuth({ userId, pluginKey: 'web_search', all: true }),
      ).resolves.toMatchObject({ deletedCount: 1 });
      expect(await harness.count({ userId })).toBe(1);

      await expect(methods.deleteAllUserPluginAuths(userId)).resolves.toMatchObject({
        deletedCount: 1,
      });
      expect(await harness.count({ userId })).toBe(0);
      expect(await harness.count({ userId: otherUserId })).toBe(1);
    });

    it('requires an auth field unless every credential is deleted', async () => {
      await expect(methods.deletePluginAuth({ userId })).rejects.toThrow(
        'authField is required when all is false',
      );
    });

    it('keeps credentials separate per tenant', async () => {
      await tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
        methods.updatePluginAuth({ ...key, value: 'a' }),
      );
      await tenantStorage.run({ tenantId: 'tenant-b' }, async () =>
        methods.updatePluginAuth({ ...key, value: 'b' }),
      );
      await expect(
        tenantStorage.run({ tenantId: 'tenant-a' }, async () => methods.findOnePluginAuth(key)),
      ).resolves.toMatchObject({ value: 'a' });
      await tenantStorage.run({ tenantId: 'tenant-b' }, async () =>
        methods.deleteAllUserPluginAuths(userId),
      );
      await expect(
        tenantStorage.run({ tenantId: 'tenant-a' }, async () => methods.findOnePluginAuth(key)),
      ).resolves.toMatchObject({ value: 'a' });
    });
  });
}
