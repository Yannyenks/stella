import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { createKeyMethods as CreateKeyMethods } from './key';
import { describeKeyConformance } from '~/contracts/key';

process.env.CREDS_KEY = 'a'.repeat(64);
process.env.CREDS_IV = 'b'.repeat(32);

let mongoServer: MongoMemoryServer;
let methods: ReturnType<typeof CreateKeyMethods>;

const oid = (value: string) => new mongoose.Types.ObjectId(value);

describeKeyConformance({
  name: 'MongoDB',
  async setup() {
    /** Imported after CREDS_* are set: the crypto module reads them when first loaded. */
    const { createKeyMethods } = await import('./key');
    const { createModels } = await import('../models');
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    createModels(mongoose);
    methods = createKeyMethods(mongoose);
    return methods;
  },
  async teardown() {
    await mongoose.disconnect();
    await mongoServer?.stop();
  },
  async reset() {
    await mongoose.models.Key.deleteMany({});
  },
  async storedValue(userId, name) {
    const row = (await mongoose.models.Key.findOne({ userId: oid(userId), name }).lean()) as {
      value: string;
    } | null;
    return row?.value;
  },
  count: (userId) => mongoose.models.Key.countDocuments({ userId: oid(userId) }),
  async insertRaw({ userId, ...row }) {
    await mongoose.models.Key.create({ userId: oid(userId), ...row });
  },
  async expire(userId, name) {
    await mongoose.models.Key.updateOne({ userId: oid(userId), name }, { expiresAt: new Date(0) });
  },
});

/** Mongo-specific: PostgreSQL enforces the same lookup with a unique index in its migration. */
describe('user key indexes', () => {
  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  it('reads a user key by user and name through an index', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    await mongoose.models.Key.syncIndexes();
    await methods.updateUserKey({ userId, name: 'openAI', value: 'sk-test' });

    const plan = await mongoose.models.Key.find({ userId, name: 'openAI' }).explain();

    expect(JSON.stringify(plan)).toContain('"IXSCAN"');
  });
});
