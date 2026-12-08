const fs = require('fs');
const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { ResourceType, AccessRoleIds, PrincipalType } = require('librechat-data-provider');
const { grantPermission } = require('~/server/services/PermissionService');
const db = require('~/models');

/**
 * STELLA : agents de base (STELLA et ses spécialistes) d'une installation neuve.
 *
 * Fichier de définitions : STELLA_SEED_AGENTS (JSON, sans aucun secret). Les agents gardent leurs
 * identifiants d'origine, que la configuration (modelSpecs) référence. Ils appartiennent au premier
 * administrateur et sont visibles par tous les utilisateurs (lecture seule). Tant qu'aucun compte
 * n'existe, la création est retentée chaque minute.
 */
async function seedStellaAgents() {
  const file = process.env.STELLA_SEED_AGENTS;
  if (!file || !fs.existsSync(file)) {
    return true;
  }
  const User = mongoose.models.User;
  const owner =
    (await User.findOne({ role: 'ADMIN' }).sort({ createdAt: 1 }).lean()) ??
    (await User.findOne({}).sort({ createdAt: 1 }).lean());
  if (!owner) {
    return false;
  }

  const definitions = JSON.parse(fs.readFileSync(file, 'utf8'));
  let created = 0;
  for (const definition of definitions) {
    if (await db.getAgent({ id: definition.id })) {
      continue;
    }
    const agent = await db.createAgent({ ...definition, author: owner._id });
    await grantPermission({
      principalType: PrincipalType.USER,
      principalId: owner._id,
      resourceType: ResourceType.AGENT,
      resourceId: agent._id,
      accessRoleId: AccessRoleIds.AGENT_OWNER,
      grantedBy: owner._id,
    });
    await grantPermission({
      principalType: PrincipalType.PUBLIC,
      principalId: null,
      resourceType: ResourceType.AGENT,
      resourceId: agent._id,
      accessRoleId: AccessRoleIds.AGENT_VIEWER,
      grantedBy: owner._id,
    });
    created++;
  }
  if (created) {
    logger.info(`[STELLA] ${created} agent(s) de base créé(s) et partagé(s) avec tous les utilisateurs`);
  }
  return true;
}

/** Lance la création au démarrage, puis chaque minute jusqu'à ce qu'un premier compte existe. */
function startStellaSeed() {
  if (!process.env.STELLA_SEED_AGENTS) {
    return;
  }
  const attempt = async () => {
    try {
      if (await seedStellaAgents()) {
        return;
      }
    } catch (error) {
      logger.warn(`[STELLA] création des agents de base : ${error.message}`);
    }
    setTimeout(attempt, 60_000).unref();
  };
  setTimeout(attempt, 5_000).unref();
}

module.exports = { seedStellaAgents, startStellaSeed };
