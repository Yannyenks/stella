import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { IMemoryEntry } from '~/types';
import { describeMemoryConformance } from '~/contracts/memory';
import { createMemoryMethods } from './memory';
import { createModels } from '~/models';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let mongoServer: InstanceType<typeof MongoMemoryServer>;
let MemoryEntry: mongoose.Model<IMemoryEntry>;

const oid = (value: string) => new mongoose.Types.ObjectId(value);

describeMemoryConformance({
  name: 'MongoDB',
  atomicUpsert: false,
  async setup() {
    mongoServer = await MongoMemoryServer.create();
    createModels(mongoose);
    MemoryEntry = mongoose.models.MemoryEntry as mongoose.Model<IMemoryEntry>;
    await mongoose.connect(mongoServer.getUri());
    return createMemoryMethods(mongoose);
  },
  async teardown() {
    await mongoose.disconnect();
    await mongoServer?.stop();
  },
  async reset() {
    await MemoryEntry.deleteMany({});
  },
  count: ({ userId, agentId }) =>
    MemoryEntry.countDocuments({ userId: oid(userId), ...(agentId ? { agentId } : {}) }),
  async stored({ userId, key }) {
    const rows = await MemoryEntry.collection
      .find({ userId: oid(userId), key })
      .project<{ value: string; tokenCount: number }>({ _id: 0, value: 1, tokenCount: 1 })
      .toArray();
    return rows;
  },
  async insertLegacy({ userId, ...row }) {
    await MemoryEntry.collection.insertOne({ userId: oid(userId), ...row, updated_at: new Date() });
  },
  failNextRead() {
    jest.spyOn(MemoryEntry, 'find').mockImplementationOnce(() => {
      throw new Error('simulated memory read failure');
    });
  },
});
