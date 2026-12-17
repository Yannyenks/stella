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
 * administrateur et sont utilisables par tous les utilisateurs (lecture seule), y compris s'ils
 * existaient déjà avant cette version. Tant qu'aucun compte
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
    const existing = await db.getAgent({ id: definition.id });
    if (existing) {
      // Agent déjà présent (installation antérieure) : il reste utilisable par tous les comptes,
      // pas seulement par l'administrateur. L'attribution est idempotente.
      await grantPermission({
        principalType: PrincipalType.PUBLIC,
        principalId: null,
        resourceType: ResourceType.AGENT,
        resourceId: existing._id,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: owner._id,
      });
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

/** Outils apparus dans une version récente, que l'agent STELLA reçoit à la mise à jour. */
const STELLA_ADDED_SERVERS = ['studio'];
/** Serveurs d'outils retirés : leur simple mention faisait attendre chaque message (reconnexions). */
const STELLA_REMOVED_SERVERS = ['bureau'];
const STELLA_AGENT_ID = 'agent_6A3M-teCY9U7zVezZe8n-';

/** Consignes ajoutées à l'agent STELLA par les mises à jour (une seule fois chacune). */
const STELLA_ADDED_INSTRUCTIONS = [
  'DICTÉE VOCALE : un message peut venir de la reconnaissance vocale et contenir des erreurs phonétiques ' +
    '(« douce » pour « douze », « fondu » pour « font du », mots coupés, ponctuation absente). Interprète toujours le sens ' +
    'le plus plausible dans le contexte, réponds à cette question-là, et ne relève l’erreur que si un doute réel subsiste.',
];

/**
 * Mise à niveau idempotente : l'agent STELLA reçoit les serveurs d'outils ajoutés depuis sa
 * création (ex. le Studio d'images), s'ils sont configurés sur ce poste. Rien n'est retiré.
 */
async function ensureStellaTools(configuredServers) {
  const Agent = mongoose.models.Agent;
  if (!Agent) return 0;
  const agent = await Agent.findOne({ id: STELLA_AGENT_ID }, { tools: 1, mcpServerNames: 1, instructions: 1 }).lean();
  if (!agent) return 0;
  const missingInstructions = STELLA_ADDED_INSTRUCTIONS.filter((text) => !(agent.instructions ?? '').includes(text.slice(0, 40)));
  if (missingInstructions.length) {
    await Agent.updateOne({ id: STELLA_AGENT_ID }, { $set: { instructions: [agent.instructions ?? '', ...missingInstructions].filter(Boolean).join('\n\n') } });
    logger.info(`[STELLA] consignes ajoutées à l'agent STELLA : ${missingInstructions.length}`);
  }
  // Retire les serveurs abandonnés qui ne sont plus configurés sur ce poste.
  const stale = STELLA_REMOVED_SERVERS.filter(
    (name) => !configuredServers.has(name) && ((agent.mcpServerNames ?? []).includes(name) || (agent.tools ?? []).includes(`sys__all__sys_mcp_${name}`)),
  );
  if (stale.length) {
    await Agent.updateOne(
      { id: STELLA_AGENT_ID },
      { $pull: { mcpServerNames: { $in: stale }, tools: { $in: stale.map((name) => `sys__all__sys_mcp_${name}`) } } },
    );
    logger.info(`[STELLA] outils retirés de l'agent STELLA (serveurs abandonnés) : ${stale.join(', ')}`);
  }
  const wanted = STELLA_ADDED_SERVERS.filter((name) => configuredServers.has(name));
  if (!wanted.length) return stale.length;
  const missing = wanted.filter((name) => !(agent.mcpServerNames ?? []).includes(name) || !(agent.tools ?? []).includes(`sys__all__sys_mcp_${name}`));
  if (!missing.length) return 0;
  await Agent.updateOne(
    { id: STELLA_AGENT_ID },
    { $addToSet: { mcpServerNames: { $each: missing }, tools: { $each: missing.map((name) => `sys__all__sys_mcp_${name}`) } } },
  );
  logger.info(`[STELLA] nouveaux outils donnés à l'agent STELLA : ${missing.join(', ')}`);
  return missing.length;
}

/** Lance la création au démarrage, puis chaque minute jusqu'à ce qu'un premier compte existe. */
function startStellaSeed() {
  setTimeout(async () => {
    try {
      const { getAppConfig } = require('~/server/services/Config');
      const config = await getAppConfig({ baseOnly: true });
      const servers = new Set(Object.keys(config?.mcpConfig ?? config?.mcpServers ?? {}));
      // Disponibilité vérifiée dès le démarrage : le modèle de l'agent STELLA, la relève et le modèle
      // rapide. Un modèle saturé est écarté avant le premier message, au lieu de le bloquer.
      try {
        const brain = require('~/server/services/stellaBrain');
        const stella = await mongoose.models.Agent?.findOne({ id: STELLA_AGENT_ID }, { provider: 1, model: 1 }).lean();
        const first = stella ? [{ endpoint: stella.provider, model: stella.model }] : [];
        for (const b of [...first, ...brain.platformFallbacks(), brain.platformFast()].filter(Boolean)) brain.watch(b, null);
      } catch (error) {
        logger.warn(`[STELLA] vérification des modèles au démarrage : ${error.message}`);
      }
      await ensureStellaTools(servers);
      // Agents métiers : créés ou mis à jour, partagés, et confiés à Stella pour la délégation.
      const { syncBusinessAgents } = require('~/server/services/stellaAgents');
      const sync = async () => {
        const result = await syncBusinessAgents({ configuredServers: servers, db, grantPermission });
        if (result.waiting) setTimeout(() => sync().catch(() => undefined), 60_000).unref();
      };
      await sync();
    } catch (error) {
      logger.warn(`[STELLA] mise à niveau des outils de l'agent : ${error.message}`);
    }
  }, 8_000).unref();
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

module.exports = { seedStellaAgents, startStellaSeed, ensureStellaTools };
