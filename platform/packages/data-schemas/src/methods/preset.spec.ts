import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { describePresetConformance } from '~/contracts/preset';
import { createPresetMethods } from './preset';
import { createModels } from '~/models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: InstanceType<typeof MongoMemoryServer>;

describePresetConformance({
  name: 'MongoDB',
  async setup() {
    mongoServer = await MongoMemoryServer.create();
    createModels(mongoose);
    await mongoose.connect(mongoServer.getUri());
    return createPresetMethods(mongoose);
  },
  async teardown() {
    await mongoose.disconnect();
    await mongoServer?.stop();
  },
  async reset() {
    await mongoose.models.Preset.deleteMany({});
  },
  async seed(presets) {
    await mongoose.models.Preset.create(presets);
  },
  async defaultsFor(owner) {
    const docs = await mongoose.models.Preset.find({ user: owner, defaultPreset: true }).lean();
    return docs.map((doc) => doc.presetId as string).sort();
  },
});
