import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { describePluginAuthConformance } from '~/contracts/pluginAuth';
import { createPluginAuthMethods } from './pluginAuth';
import { createModels } from '~/models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: InstanceType<typeof MongoMemoryServer>;

describePluginAuthConformance({
  name: 'MongoDB',
  atomicUpsert: false,
  async setup() {
    mongoServer = await MongoMemoryServer.create();
    createModels(mongoose);
    await mongoose.connect(mongoServer.getUri());
    return createPluginAuthMethods(mongoose);
  },
  async teardown() {
    await mongoose.disconnect();
    await mongoServer?.stop();
  },
  async reset() {
    await mongoose.models.PluginAuth.deleteMany({});
  },
  count: (filter) => mongoose.models.PluginAuth.countDocuments(filter),
});
