/* eslint-disable jest/no-export -- Shared behavioral suite, invoked by each engine's spec. */
import { Types } from 'mongoose';
import { ErrorTypes } from 'librechat-data-provider';
import type { KeyMethods } from '~/methods/key';
import { tenantStorage } from '~/config/tenantContext';

export interface KeyHarness {
  readonly name: string;
  setup(): Promise<KeyMethods>;
  teardown(): Promise<void>;
  reset(): Promise<void>;
  /** The stored (encrypted) value, read around the methods under test. */
  storedValue(userId: string, name: string): Promise<string | undefined>;
  count(userId: string): Promise<number>;
  /** Writes a row as an earlier release would have, bypassing the methods. */
  insertRaw(row: { userId: string; name: string; value: string }): Promise<void>;
  /** Moves a key's expiry into the past without waiting for real time to pass. */
  expire(userId: string, name: string): Promise<void>;
}

export function describeKeyConformance(harness: KeyHarness): void {
  describe(`user key contract: ${harness.name}`, () => {
    let methods: KeyMethods;
    const userId = new Types.ObjectId().toString();
    const otherUserId = new Types.ObjectId().toString();

    beforeAll(async () => {
      methods = await harness.setup();
    });
    afterAll(() => harness.teardown());
    beforeEach(() => harness.reset());

    it('writes the random-IV v3 format by default and reads it back', async () => {
      await methods.updateUserKey({ userId, name: 'openAI', value: 'sk-test' });
      await methods.updateUserKey({ userId, name: 'anthropic', value: 'sk-test' });
      const first = await harness.storedValue(userId, 'openAI');
      const second = await harness.storedValue(userId, 'anthropic');
      expect(first).toMatch(/^v3:[0-9a-f]{32}:[0-9a-f]+$/);
      expect(first).not.toBe(second);
      await expect(methods.getUserKey({ userId, name: 'openAI' })).resolves.toBe('sk-test');
    });

    it('replaces the value and expiry of an existing key instead of duplicating it', async () => {
      const expiresAt = new Date(Date.now() + 60_000);
      await methods.updateUserKey({ userId, name: 'openAI', value: 'first', expiresAt });
      await expect(methods.getUserKeyExpiry({ userId, name: 'openAI' })).resolves.toEqual({
        expiresAt: expect.any(Date),
      });

      await methods.updateUserKey({ userId, name: 'openAI', value: 'second' });
      expect(await harness.count(userId)).toBe(1);
      await expect(methods.getUserKey({ userId, name: 'openAI' })).resolves.toBe('second');
      await expect(methods.getUserKeyExpiry({ userId, name: 'openAI' })).resolves.toEqual({
        expiresAt: 'never',
      });
    });

    it('reports a missing key without throwing from the expiry lookup', async () => {
      await expect(methods.getUserKeyExpiry({ userId, name: 'none' })).resolves.toEqual({
        expiresAt: null,
      });
      await expect(methods.getUserKey({ userId, name: 'none' })).rejects.toThrow(
        ErrorTypes.NO_USER_KEY,
      );
    });

    it('reads only active keys for discovery even before expired keys are removed', async () => {
      await methods.updateUserKey({
        userId,
        name: 'openAI',
        value: JSON.stringify({ apiKey: 'fixture-key' }),
        expiresAt: new Date(Date.now() + 60_000),
      });
      await expect(
        methods.getUserKeyValues({ userId, name: 'openAI', activeOnly: true }),
      ).resolves.toEqual({ apiKey: 'fixture-key' });
      await harness.expire(userId, 'openAI');
      await expect(
        methods.getUserKeyValues({ userId, name: 'openAI', activeOnly: true }),
      ).rejects.toThrow(ErrorTypes.NO_USER_KEY);
    });

    it('rejects a stored value that is not JSON when values are requested', async () => {
      await methods.updateUserKey({ userId, name: 'openAI', value: 'not json' });
      await expect(methods.getUserKeyValues({ userId, name: 'openAI' })).rejects.toThrow(
        ErrorTypes.INVALID_USER_KEY,
      );
    });

    it('writes the fixed-IV format only when writeFormat is legacy', async () => {
      await methods.updateUserKey({
        userId,
        name: 'openAI',
        value: 'sk-test',
        writeFormat: 'legacy',
      });
      expect(await harness.storedValue(userId, 'openAI')).toMatch(/^[0-9a-f]+$/);
      await expect(methods.getUserKey({ userId, name: 'openAI' })).resolves.toBe('sk-test');
    });

    it('still reads legacy values written by earlier releases', async () => {
      /** Loaded lazily: the crypto module reads CREDS_KEY/CREDS_IV when first imported. */
      const { encrypt } = await import('~/crypto');
      await harness.insertRaw({
        userId,
        name: 'google',
        value: await encrypt(JSON.stringify({ apiKey: 'legacy-key' })),
      });
      await expect(methods.getUserKeyValues({ userId, name: 'google' })).resolves.toEqual({
        apiKey: 'legacy-key',
      });
    });

    it('deletes one named key, or every key of one user', async () => {
      await methods.updateUserKey({ userId, name: 'openAI', value: 'a' });
      await methods.updateUserKey({ userId, name: 'google', value: 'b' });
      await methods.updateUserKey({ userId: otherUserId, name: 'openAI', value: 'c' });

      await methods.deleteUserKey({ userId, name: 'openAI' });
      expect(await harness.count(userId)).toBe(1);

      await methods.deleteUserKey({ userId, all: true });
      expect(await harness.count(userId)).toBe(0);
      await expect(methods.getUserKey({ userId: otherUserId, name: 'openAI' })).resolves.toBe('c');
    });

    it('keeps keys of the same name separate per tenant', async () => {
      await tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
        methods.updateUserKey({ userId, name: 'openAI', value: 'a' }),
      );
      await tenantStorage.run({ tenantId: 'tenant-b' }, async () =>
        methods.updateUserKey({ userId, name: 'openAI', value: 'b' }),
      );
      await expect(
        tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
          methods.getUserKey({ userId, name: 'openAI' }),
        ),
      ).resolves.toBe('a');
      await tenantStorage.run({ tenantId: 'tenant-b' }, async () =>
        methods.deleteUserKey({ userId, all: true }),
      );
      await expect(
        tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
          methods.getUserKey({ userId, name: 'openAI' }),
        ),
      ).resolves.toBe('a');
    });
  });
}
