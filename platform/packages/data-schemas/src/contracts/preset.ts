/* eslint-disable jest/no-export -- Shared behavioral suite, invoked by each engine's spec. */
import { Types } from 'mongoose';
import type { PresetMethods } from '~/methods/preset';
import { tenantStorage } from '~/config/tenantContext';

type Stored = Record<string, unknown>;

export interface PresetHarness {
  readonly name: string;
  setup(): Promise<PresetMethods>;
  teardown(): Promise<void>;
  reset(): Promise<void>;
  /** Writes presets as stored rows, bypassing the default-demotion logic under test. */
  seed(presets: Array<Stored & { user: string; presetId: string }>): Promise<void>;
  /** presetIds of a user's presets currently flagged as default. */
  defaultsFor(user: string): Promise<string[]>;
}

function list(result: Awaited<ReturnType<PresetMethods['getPresets']>>): Stored[] {
  if (!Array.isArray(result)) {
    throw new Error(`getPresets failed: ${result.message}`);
  }
  return result as Stored[];
}

export function describePresetConformance(harness: PresetHarness): void {
  describe(`preset contract: ${harness.name}`, () => {
    let methods: PresetMethods;
    const user = new Types.ObjectId().toString();
    const otherUser = new Types.ObjectId().toString();

    beforeAll(async () => {
      methods = await harness.setup();
    });
    afterAll(() => harness.teardown());
    beforeEach(() => harness.reset());

    it('demotes every other default of the same user, leaving other users untouched', async () => {
      await harness.seed([
        { user, presetId: 'a', title: 'a', endpoint: 'openAI', defaultPreset: true, order: 0 },
        { user, presetId: 'b', title: 'b', endpoint: 'openAI', defaultPreset: true, order: 0 },
        {
          user: otherUser,
          presetId: 'x',
          title: 'x',
          endpoint: 'openAI',
          defaultPreset: true,
          order: 0,
        },
      ]);

      await methods.savePreset(user, {
        presetId: 'c',
        title: 'c',
        endpoint: 'openAI',
        defaultPreset: true,
      });

      expect(await harness.defaultsFor(user)).toEqual(['c']);
      expect(await harness.defaultsFor(otherUser)).toEqual(['x']);
    });

    it('keeps the default flag when re-saving the current default', async () => {
      await methods.savePreset(user, {
        presetId: 'a',
        title: 'a',
        endpoint: 'openAI',
        defaultPreset: true,
      });
      await methods.savePreset(user, {
        presetId: 'a',
        title: 'renamed',
        endpoint: 'openAI',
        defaultPreset: true,
      });

      expect(await harness.defaultsFor(user)).toEqual(['a']);
    });

    it('clears the default flag and order when defaultPreset is false', async () => {
      await methods.savePreset(user, {
        presetId: 'a',
        title: 'a',
        endpoint: 'openAI',
        defaultPreset: true,
      });
      const saved = await methods.savePreset(user, { presetId: 'a', defaultPreset: false });

      expect(saved).toMatchObject({ presetId: 'a', title: 'a' });
      expect((saved as Stored).defaultPreset).toBeUndefined();
      expect((saved as Stored).order).toBeUndefined();
      expect(await harness.defaultsFor(user)).toEqual([]);
    });

    it('creates with schema defaults, casts fields, and drops unknown ones', async () => {
      const saved = (await methods.savePreset(user, {
        presetId: 'p',
        endpoint: 'openAI',
        temperature: '0.5',
        notInSchema: 'dropped',
        user: otherUser,
      })) as Stored;

      expect(saved).toMatchObject({ presetId: 'p', user, title: 'New Chat', temperature: 0.5 });
      expect(saved.notInSchema).toBeUndefined();
      expect(saved._id?.toString()).toMatch(/^[0-9a-f]{24}$/);
    });

    it('merges an update into the stored preset and can rename it', async () => {
      await methods.savePreset(user, {
        presetId: 'p',
        title: 'first',
        endpoint: 'openAI',
        model: 'm1',
      });
      const renamed = (await methods.savePreset(user, {
        presetId: 'p',
        newPresetId: 'q',
        model: 'm2',
      })) as Stored;

      expect(renamed).toMatchObject({
        presetId: 'q',
        title: 'first',
        endpoint: 'openAI',
        model: 'm2',
      });
      const presets = list(await methods.getPresets(user));
      expect(presets.map((preset) => preset.presetId)).toEqual(['q']);
    });

    it('stores tool names, unwrapping plugin objects', async () => {
      const saved = (await methods.savePreset(user, {
        presetId: 'p',
        endpoint: 'gptPlugins',
        tools: ['calculator', { pluginKey: 'web_search' }, { other: true }],
      })) as Stored;

      expect(saved.tools).toEqual(['calculator', 'web_search']);
    });

    it('rejects a value the schema cannot cast without storing it', async () => {
      await expect(
        methods.savePreset(user, { presetId: 'p', endpoint: 'openAI', temperature: 'hot' }),
      ).resolves.toEqual({ message: 'Error saving preset' });
      expect(list(await methods.getPresets(user))).toEqual([]);
    });

    it('lists by order, then most recently updated first', async () => {
      await methods.savePreset(user, { presetId: 'old', endpoint: 'openAI' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      await methods.savePreset(user, { presetId: 'new', endpoint: 'openAI' });
      await methods.savePreset(user, {
        presetId: 'default',
        endpoint: 'openAI',
        defaultPreset: true,
      });
      await methods.savePreset(otherUser, { presetId: 'foreign', endpoint: 'openAI' });

      const presets = list(await methods.getPresets(user));
      expect(presets.map((preset) => preset.presetId)).toEqual(['default', 'new', 'old']);
      expect(list(await methods.getPresets(user, { presetId: 'old' }))).toHaveLength(1);
    });

    it('deletes one preset or all of a user', async () => {
      await methods.savePreset(user, { presetId: 'a', endpoint: 'openAI' });
      await methods.savePreset(user, { presetId: 'b', endpoint: 'openAI' });
      await methods.savePreset(otherUser, { presetId: 'a', endpoint: 'openAI' });

      await expect(methods.deletePresets(user, { presetId: 'a' })).resolves.toMatchObject({
        deletedCount: 1,
      });
      await expect(methods.deletePresets(user)).resolves.toMatchObject({ deletedCount: 1 });
      expect(list(await methods.getPresets(otherUser))).toHaveLength(1);
    });

    it('keeps presets separate per tenant', async () => {
      await tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
        methods.savePreset(user, { presetId: 'p', title: 'a', endpoint: 'openAI' }),
      );
      await tenantStorage.run({ tenantId: 'tenant-b' }, async () =>
        methods.savePreset(user, { presetId: 'p', title: 'b', endpoint: 'openAI' }),
      );
      const inA = await tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
        methods.getPresets(user),
      );
      expect(list(inA).map((preset) => preset.title)).toEqual(['a']);
    });
  });
}
