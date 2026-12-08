/* eslint-disable jest/no-export -- Shared behavioral suite, invoked by each engine's spec. */
import { Types } from 'mongoose';
import type { MemoryMethods } from '~/methods/memory';
import { tenantStorage } from '~/config/tenantContext';

export interface MemoryHarness {
  readonly name: string;
  /**
   * Whether concurrent `setMemory` calls on one key are guaranteed to leave a single row.
   * PostgreSQL enforces it with a unique index; the Mongo schema has none (upstream gap), so
   * racing upserts there can insert duplicates.
   */
  readonly atomicUpsert: boolean;
  setup(): Promise<MemoryMethods>;
  teardown(): Promise<void>;
  reset(): Promise<void>;
  /** Counts stored rows; an omitted `agentId` spans every partition. */
  count(filter: { userId: string; agentId?: string }): Promise<number>;
  /** Raw rows for one key across partitions, read around the methods under test. */
  stored(filter: { userId: string; key: string }): Promise<{ value: string; tokenCount: number }[]>;
  /** Writes a pre-partition row: no agent field at all. */
  insertLegacy(row: {
    userId: string;
    key: string;
    value: string;
    tokenCount: number;
  }): Promise<void>;
  /** Fails the next storage read, not the public method under test. */
  failNextRead(): void;
}

export function describeMemoryConformance(harness: MemoryHarness): void {
  describe(`memory contract: ${harness.name}`, () => {
    let methods: MemoryMethods;
    const userId = new Types.ObjectId().toString();
    const otherUserId = new Types.ObjectId().toString();
    const agentId = 'agent_partition_a';
    const otherAgentId = 'agent_partition_b';

    beforeAll(async () => {
      methods = await harness.setup();
    });
    afterAll(() => harness.teardown());
    beforeEach(() => harness.reset());

    it('writes to the shared personal pool when agentId is omitted', async () => {
      await methods.setMemory({ userId, key: 'preference', value: 'likes tea', tokenCount: 3 });

      const personal = await methods.getUserMemories({ userId });
      expect(personal).toHaveLength(1);
      expect(personal[0].agentId == null).toBe(true);
      expect(await methods.getUserMemories({ userId, agentId })).toHaveLength(0);
    });

    it('isolates the same key across partitions', async () => {
      await methods.setMemory({ userId, key: 'context', value: 'personal', tokenCount: 1 });
      await methods.setMemory({ userId, key: 'context', value: 'agent a', tokenCount: 2, agentId });
      await methods.setMemory({
        userId,
        key: 'context',
        value: 'agent b',
        tokenCount: 3,
        agentId: otherAgentId,
      });

      const personal = await methods.getUserMemories({ userId });
      const partitionA = await methods.getUserMemories({ userId, agentId });
      const partitionB = await methods.getUserMemories({ userId, agentId: otherAgentId });

      expect(personal.map((m) => m.value)).toEqual(['personal']);
      expect(partitionA.map((m) => m.value)).toEqual(['agent a']);
      expect(partitionB.map((m) => m.value)).toEqual(['agent b']);
      expect(await harness.count({ userId })).toBe(3);
    });

    it('upserts within a partition instead of duplicating', async () => {
      await methods.setMemory({ userId, key: 'context', value: 'first', tokenCount: 1, agentId });
      await methods.setMemory({ userId, key: 'context', value: 'second', tokenCount: 2, agentId });

      const partitionA = await methods.getUserMemories({ userId, agentId });
      expect(partitionA).toHaveLength(1);
      expect(partitionA[0].value).toBe('second');
    });

    if (harness.atomicUpsert) {
      it('keeps one row per key when setMemory calls race', async () => {
        await Promise.all(
          Array.from({ length: 8 }, (_, index) =>
            methods.setMemory({
              userId,
              key: 'race',
              value: `v${index}`,
              tokenCount: index,
              agentId,
            }),
          ),
        );
        expect(await harness.count({ userId, agentId })).toBe(1);
      });
    }

    it('treats legacy entries without an agentId field as the personal pool', async () => {
      await harness.insertLegacy({
        userId,
        key: 'legacy',
        value: 'pre-partition entry',
        tokenCount: 4,
      });

      const personal = await methods.getUserMemories({ userId });
      expect(personal.map((m) => m.key)).toEqual(['legacy']);

      await methods.setMemory({ userId, key: 'legacy', value: 'updated', tokenCount: 4 });
      expect(await harness.count({ userId })).toBe(1);
      expect((await methods.getUserMemories({ userId }))[0].value).toBe('updated');
    });

    it('deletes only within the targeted partition', async () => {
      await methods.setMemory({ userId, key: 'context', value: 'personal', tokenCount: 1 });
      await methods.setMemory({ userId, key: 'context', value: 'agent a', tokenCount: 2, agentId });

      expect((await methods.deleteMemory({ userId, key: 'context', agentId })).ok).toBe(true);
      expect(await methods.getUserMemories({ userId })).toHaveLength(1);
      expect(await methods.getUserMemories({ userId, agentId })).toHaveLength(0);
      expect((await methods.deleteMemory({ userId, key: 'context', agentId })).ok).toBe(false);
    });

    it('updates by opaque id only for the owning user and selected partition', async () => {
      await methods.setMemory({
        userId,
        key: 'private_key',
        value: 'before',
        tokenCount: 1,
        agentId,
      });
      const [stored] = await methods.getUserMemories({ userId, agentId });
      const id = stored._id.toString();

      await expect(
        methods.setMemoryById({
          userId: otherUserId,
          id,
          value: 'wrong owner',
          tokenCount: 2,
          agentId,
        }),
      ).resolves.toEqual({ ok: false });
      await expect(
        methods.setMemoryById({
          userId,
          id,
          value: 'wrong partition',
          tokenCount: 2,
          agentId: otherAgentId,
        }),
      ).resolves.toEqual({ ok: false });

      const result = await methods.setMemoryById({
        userId,
        id,
        value: 'after',
        tokenCount: 2,
        agentId,
      });
      expect(result).toMatchObject({
        ok: true,
        memory: { key: 'private_key', value: 'after', tokenCount: 2, agentId },
      });
      expect(result.memory?._id.toString()).toBe(id);
      expect(await methods.getUserMemories({ userId, agentId })).toHaveLength(1);
    });

    it('rejects malformed ids and invalid keys on update', async () => {
      await methods.setMemory({ userId, key: 'valid', value: 'v', agentId });
      const [stored] = await methods.getUserMemories({ userId, agentId });

      await expect(
        methods.setMemoryById({ userId, id: 'not-an-id', value: 'x', agentId }),
      ).resolves.toEqual({ ok: false });
      await expect(methods.deleteMemoryById({ userId, id: 'not-an-id', agentId })).resolves.toEqual(
        {
          ok: false,
        },
      );
      await expect(
        methods.setMemoryById({
          userId,
          id: stored._id.toString(),
          key: 'Bad-Key',
          value: 'x',
          agentId,
        }),
      ).rejects.toThrow('Failed to update memory');
    });

    it('renames by opaque id without creating a duplicate record', async () => {
      await methods.setMemory({ userId, key: 'first', value: 'one', agentId });
      await methods.setMemory({ userId, key: 'second', value: 'two', agentId });
      const first = (await methods.getUserMemories({ userId, agentId })).find(
        (memory) => memory.key === 'first',
      );
      expect(first).toBeDefined();

      const conflict = await methods.setMemoryById({
        userId,
        id: first?._id.toString() ?? '',
        key: 'second',
        value: 'updated',
        agentId,
      });
      expect(conflict).toEqual({ ok: false, conflict: true });

      const renamed = await methods.setMemoryById({
        userId,
        id: first?._id.toString() ?? '',
        key: 'renamed',
        value: 'updated',
        agentId,
      });
      expect(renamed).toMatchObject({ ok: true, memory: { key: 'renamed', value: 'updated' } });
      expect(await harness.count({ userId, agentId })).toBe(2);
    });

    it('updates and deletes by opaque id only in the owning tenant', async () => {
      const id = await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
        await methods.setMemory({ userId, key: 'private_key', value: 'stored', agentId });
        const [stored] = await methods.getUserMemories({ userId, agentId });
        return stored._id.toString();
      });

      await expect(
        tenantStorage.run({ tenantId: 'tenant-b' }, async () =>
          methods.setMemoryById({ userId, id, value: 'wrong tenant', agentId }),
        ),
      ).resolves.toEqual({ ok: false });
      await expect(
        tenantStorage.run({ tenantId: 'tenant-b' }, async () =>
          methods.getUserMemories({ userId, agentId }),
        ),
      ).resolves.toEqual([]);
      await expect(
        tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
          methods.getUserMemories({ userId, agentId }),
        ),
      ).resolves.toEqual([expect.objectContaining({ value: 'stored' })]);
      await expect(
        tenantStorage.run({ tenantId: 'tenant-b' }, async () =>
          methods.deleteMemoryById({ userId, id, agentId }),
        ),
      ).resolves.toEqual({ ok: false });
      await expect(
        tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
          methods.deleteMemoryById({ userId: otherUserId, id, agentId }),
        ),
      ).resolves.toEqual({ ok: false });
      await expect(
        tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
          methods.deleteMemoryById({ userId, id, agentId: otherAgentId }),
        ),
      ).resolves.toEqual({ ok: false });
      await expect(
        tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
          methods.deleteMemoryById({ userId, id, agentId }),
        ),
      ).resolves.toEqual({ ok: true });
    });

    it('stamps the active tenant on new rows', async () => {
      await tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
        methods.setMemory({ userId, key: 'scoped', value: 'a' }),
      );
      await tenantStorage.run({ tenantId: 'tenant-b' }, async () =>
        methods.setMemory({ userId, key: 'scoped', value: 'b' }),
      );
      const values = (await harness.stored({ userId, key: 'scoped' }))
        .map((row) => row.value)
        .sort();
      expect(values).toEqual(['a', 'b']);
    });

    it('scopes createMemory duplicate detection to the partition', async () => {
      await methods.createMemory({ userId, key: 'context', value: 'personal', tokenCount: 1 });

      await expect(
        methods.createMemory({ userId, key: 'context', value: 'dupe', tokenCount: 1 }),
      ).rejects.toThrow('already exists');

      const created = await methods.createMemory({
        userId,
        key: 'context',
        value: 'agent a',
        tokenCount: 2,
        agentId,
      });
      expect(created.ok).toBe(true);
    });

    it('createMemory never overwrites an existing entry and stores one document per key', async () => {
      await methods.createMemory({ userId, key: 'context', value: 'original', tokenCount: 1 });
      const results = await Promise.allSettled([
        methods.createMemory({ userId, key: 'context', value: 'dupe 1', tokenCount: 9 }),
        methods.createMemory({ userId, key: 'context', value: 'dupe 2', tokenCount: 9 }),
      ]);

      expect(results.every((result) => result.status === 'rejected')).toBe(true);
      const stored = await harness.stored({ userId, key: 'context' });
      expect(stored).toEqual([{ value: 'original', tokenCount: 1 }]);
    });

    it('ignores the reserved "nothing" key', async () => {
      await expect(methods.setMemory({ userId, key: 'Nothing', value: 'x' })).resolves.toEqual({
        ok: false,
      });
      await expect(methods.createMemory({ userId, key: 'nothing', value: 'x' })).resolves.toEqual({
        ok: false,
      });
      expect(await harness.count({ userId })).toBe(0);
    });

    it('formats memories per partition with partition-scoped totals', async () => {
      await methods.setMemory({ userId, key: 'one', value: 'personal one', tokenCount: 5 });
      await methods.setMemory({ userId, key: 'two', value: 'agent two', tokenCount: 7, agentId });

      const personal = await methods.getFormattedMemories({ userId });
      expect(personal.totalTokens).toBe(5);
      expect(personal.tokenCountsByKey).toEqual(new Map([['one', 5]]));
      expect(personal.withoutKeys).toContain('personal one');
      expect(personal.withoutKeys).not.toContain('agent two');

      const partitionA = await methods.getFormattedMemories({ userId, agentId });
      expect(partitionA.totalTokens).toBe(7);
      expect(partitionA.tokenCountsByKey).toEqual(new Map([['two', 7]]));
      expect(partitionA.withKeys).toContain('"key": "two"');
      expect(partitionA.withKeys).not.toContain('personal one');
    });

    it('signals a read failure rather than reporting an empty memory partition', async () => {
      harness.failNextRead();
      await expect(methods.getFormattedMemories({ userId })).resolves.toEqual({
        withKeys: undefined,
        withoutKeys: undefined,
        totalTokens: 0,
        tokenCountsByKey: new Map(),
        readFailed: true,
      });
      await expect(methods.getFormattedMemories({ userId })).resolves.toEqual({
        withKeys: '',
        withoutKeys: '',
        totalTokens: 0,
        tokenCountsByKey: new Map(),
      });
    });

    it('returns every partition from getAllUserMemories and wipes them all on deleteAllUserMemories', async () => {
      await methods.setMemory({ userId, key: 'one', value: 'personal', tokenCount: 1 });
      await methods.setMemory({ userId, key: 'two', value: 'agent a', tokenCount: 1, agentId });
      await methods.setMemory({ userId: otherUserId, key: 'three', value: 'other', tokenCount: 1 });

      expect(await methods.getAllUserMemories(userId)).toHaveLength(2);
      expect(await methods.deleteAllUserMemories(userId)).toBe(2);
      expect(await harness.count({ userId: otherUserId })).toBe(1);
    });
  });
}
