const mongoose = require('mongoose');
const {
  createMethods,
  createToolFavoriteMethods,
  createPostgresFavoriteBackend,
  STELLA_POSTGRES_DOMAINS,
  stellaDomainMethodNames,
  createStellaPostgresBackend,
} = require('@librechat/data-schemas');
const {
  matchModelName,
  findMatchingPattern,
  isDeploymentSkillId,
  isSharedLinksEnabled,
  createMessageBudgetReader,
  createFavoriteRuntime,
  createStellaPersistence,
  getPersistenceConfig,
  createChannelStorageConfigReader,
} = require('@librechat/api');
const getLogStores = require('~/cache/getLogStores');

const messageBudget = createMessageBudgetReader();
const channelStorageConfig = createChannelStorageConfigReader();

const favorites = createFavoriteRuntime(
  createToolFavoriteMethods(mongoose),
  process.env,
  createPostgresFavoriteBackend,
);

const mongoMethods = createMethods(mongoose, {
  toolFavorites: favorites.methods,
  matchModelName,
  findMatchingPattern,
  isExternalSkillId: isDeploymentSkillId,
  getCache: getLogStores,
  getChannelStorageConfig: channelStorageConfig.getConfig,
  getMCPAppMessageBudget: messageBudget.getBudget,
  allowSharedLinks: isSharedLinksEnabled(),
});

/** STELLA: domains listed in `persistence.stella.domains` are served from PostgreSQL. */
const stella = createStellaPersistence(mongoMethods, process.env, {
  domains: STELLA_POSTGRES_DOMAINS,
  methodNames: stellaDomainMethodNames,
  createBackend: createStellaPostgresBackend,
});
const methods = stella.methods;

const seedDatabase = async () => {
  await methods.initializeRoles();
  await methods.seedDefaultRoles();
  await methods.ensureDefaultCategories();
  await methods.seedSystemGrants();
};

module.exports = {
  ...methods,
  /** Also selects STELLA's storage domains: both read the same deployment-only `persistence`. */
  initializeFavorites: async (config) => {
    const persistence = getPersistenceConfig(config);
    await favorites.initialize(persistence);
    await stella.initialize(persistence);
  },
  closeFavorites: async () => {
    const results = await Promise.allSettled([favorites.close(), stella.close()]);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) {
      throw failure.reason;
    }
  },
  initializeMessageBudget: messageBudget.initialize,
  initializeChannelStorageConfig: channelStorageConfig.initialize,
  seedDatabase,
};
