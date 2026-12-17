const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { logger } = require('@librechat/data-schemas');
const { ResourceType, AccessRoleIds, PrincipalType } = require('librechat-data-provider');

/**
 * STELLA — agents métiers : un spécialiste senior par domaine (comptabilité SYSCOHADA, fiscalité,
 * juridique OHADA, douane, BTP, santé…), décrit dans agents-metiers/catalogue.json.
 *
 * Au démarrage, chaque agent est créé ou mis à jour (sans écraser une modification faite par
 * l'utilisateur dans l'éditeur d'agents), partagé avec tous les comptes, et ajouté aux
 * spécialistes auxquels Stella délègue. Le modèle suit le niveau de l'agent (rapide, standard,
 * expert) et les clés disponibles.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const CATALOGUE = () => process.env.STELLA_AGENTS_CATALOGUE || path.join(ROOT, 'agents-metiers', 'catalogue.json');
const STELLA_AGENT_ID = 'agent_6A3M-teCY9U7zVezZe8n-';
const PREFIX = 'agent_metier_';

const agentIdOf = (slug) => `${PREFIX}${slug.replace(/[^a-z0-9-]/gi, '-')}`;
const isBusinessAgent = (id) => typeof id === 'string' && id.startsWith(PREFIX);

let cached = null;
/** Catalogue lu une fois (relu si le fichier change). */
function loadCatalogue() {
  const file = CATALOGUE();
  const stat = fs.statSync(file);
  if (!cached || cached.mtime !== stat.mtimeMs) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    cached = { mtime: stat.mtimeMs, data };
  }
  return cached.data;
}

/**
 * Modèle selon le niveau de l'agent. STELLA_AGENTS_FOURNISSEUR : « nvidia », « anthropic » ou
 * « auto » (NVIDIA si sa clé est configurée, sinon Claude).
 */
function modelFor(niveau, env = process.env) {
  const choice = (env.STELLA_AGENTS_FOURNISSEUR || 'auto').toLowerCase();
  const nvidia = choice === 'nvidia' || (choice === 'auto' && Boolean(env.NVIDIA_KEY_RAISONNEMENT));
  if (nvidia) {
    // Qwen 4 : sans réflexion pour les tâches rapides, avec réflexion pour les autres.
    return niveau === 'rapide'
      ? { provider: 'NVIDIA-rapide', model: 'qwen/qwen4-35b-a3b', model_parameters: { maxContextTokens: 262144 } }
      : { provider: 'NVIDIA', model: 'qwen/qwen4-35b-a3b', model_parameters: { maxContextTokens: 262144 } };
  }
  const model = { rapide: 'claude-haiku-5-5', standard: 'claude-sonnet-5-5', expert: 'claude-opus-5-5' }[niveau] ?? 'claude-sonnet-5-5';
  return { provider: 'anthropic', model, model_parameters: {} };
}

/** Définition complète d'un agent à partir de son entrée du catalogue. */
function definitionOf(entry, catalogue, configuredServers, env = process.env) {
  const servers = entry.outils.filter((name) => configuredServers.has(name));
  const apps = [
    ...entry.logiciels.map((l) => `${l.nom} (bureau_ouvrir_application avec « ${l.ouvrir} »)`),
    ...entry.sites.map((s) => `${s.nom} (${s.url})`),
  ];
  const instructions = [
    catalogue.commun,
    `TON MÉTIER — ${entry.nom}. ${entry.expertise}`,
    apps.length ? `TES OUTILS DE TRAVAIL : ${apps.join(' ; ')}.` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const { provider, model, model_parameters } = modelFor(entry.niveau, env);
  return {
    id: agentIdOf(entry.slug),
    name: entry.nom,
    description: entry.description,
    instructions,
    provider,
    model,
    model_parameters,
    tools: servers.map((name) => `sys__all__sys_mcp_${name}`),
    mcpServerNames: servers,
    conversation_starters: entry.exemples.slice(0, 4),
    category: 'stella-metier',
  };
}

const fingerprint = (def) =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify([def.name, def.description, def.instructions, def.provider, def.model, def.tools]))
    .digest('hex')
    .slice(0, 16);

/** Empreintes du catalogue appliqué : une modification faite à la main n'est pas écrasée. */
const Applied =
  mongoose.models.StellaAgentCatalogue ||
  mongoose.model(
    'StellaAgentCatalogue',
    new mongoose.Schema({ id: { type: String, unique: true }, hash: String }, { collection: 'stella_agents_catalogue', timestamps: true }),
  );

/**
 * Crée ou met à jour les agents métiers. Un agent est mis à jour seulement s'il est encore tel que
 * le catalogue l'avait laissé (son empreinte n'a pas bougé) : les retouches de l'utilisateur restent.
 */
async function syncBusinessAgents({ configuredServers, db, grantPermission, env = process.env }) {
  const Agent = mongoose.models.Agent;
  const User = mongoose.models.User;
  if (!Agent || !User) return { created: 0, updated: 0, total: 0 };
  const owner =
    (await User.findOne({ role: 'ADMIN' }).sort({ createdAt: 1 }).lean()) ?? (await User.findOne({}).sort({ createdAt: 1 }).lean());
  if (!owner) return { created: 0, updated: 0, total: 0, waiting: true };

  const catalogue = loadCatalogue();
  const poles = poleDefinitions(catalogue, configuredServers, env);
  const definitions = [...catalogue.agents.map((entry) => definitionOf(entry, catalogue, configuredServers, env)), ...poles];
  let created = 0;
  let updated = 0;
  for (const def of definitions) {
    const hash = fingerprint(def);
    const existing = await Agent.findOne({ id: def.id }).lean();
    if (!existing) {
      const agent = await db.createAgent({ ...def, author: owner._id });
      for (const [principalType, principalId, accessRoleId] of [
        [PrincipalType.USER, owner._id, AccessRoleIds.AGENT_OWNER],
        [PrincipalType.PUBLIC, null, AccessRoleIds.AGENT_VIEWER],
      ]) {
        await grantPermission({ principalType, principalId, resourceType: ResourceType.AGENT, resourceId: agent._id, accessRoleId, grantedBy: owner._id });
      }
      await Applied.updateOne({ id: def.id }, { $set: { hash } }, { upsert: true });
      created++;
      continue;
    }
    const applied = await Applied.findOne({ id: def.id }).lean();
    const current = fingerprint({ ...def, ...pick(existing, ['name', 'description', 'instructions', 'provider', 'model', 'tools']) });
    const untouched = !applied || applied.hash === current;
    if (untouched && current !== hash) {
      const { id: _id, ...fields } = def;
      await Agent.updateOne({ id: def.id }, { $set: fields });
      await Applied.updateOne({ id: def.id }, { $set: { hash } }, { upsert: true });
      updated++;
    } else if (!applied) {
      await Applied.updateOne({ id: def.id }, { $set: { hash: current } }, { upsert: true });
    }
  }

  // Stella délègue aux pôles (un par domaine), pas aux 55 agents : le moteur refuse plus de 50
  // sous-agents, et chaque sous-agent chargé ralentit chaque message. Les agents individuels
  // restent disponibles en conversation directe.
  const poleIds = poles.map((p) => p.id);
  const stella = await Agent.findOne({ id: STELLA_AGENT_ID }, { subagents: 1 }).lean();
  if (stella) {
    const kept = (stella.subagents?.agent_ids ?? []).filter((id) => !isBusinessAgent(id));
    await Agent.updateOne(
      { id: STELLA_AGENT_ID },
      { $set: { 'subagents.enabled': true, 'subagents.agent_ids': [...new Set([...kept, ...poleIds])] } },
    );
  }

  const total = catalogue.agents.length;
  if (created || updated) logger.info(`[STELLA] agents métiers : ${created} créé(s), ${updated} mis à jour, ${total} au catalogue, ${poles.length} pôles pour Stella`);
  return { created, updated, total, poles: poles.length };
}

/** Nombre maximal d'agents réunis dans un pôle (au-delà, le pôle est partagé). */
const POLE_SIZE = 8;

/**
 * Pôles de délégation : un agent par domaine qui réunit l'expertise de ses agents (les secteurs,
 * nombreux, sont répartis en plusieurs pôles). Stella confie une tâche au pôle concerné.
 */
function poleDefinitions(catalogue, configuredServers, env = process.env) {
  const poles = [];
  for (const groupe of catalogue.groupes) {
    const members = catalogue.agents.filter((a) => a.groupe === groupe.id);
    for (let i = 0; i < members.length; i += POLE_SIZE) {
      const part = members.slice(i, i + POLE_SIZE);
      const n = Math.floor(i / POLE_SIZE) + 1;
      const many = members.length > POLE_SIZE;
      const servers = [...new Set(part.flatMap((a) => a.outils))].filter((s) => configuredServers.has(s));
      const apps = [...new Map(part.flatMap((a) => a.logiciels).map((l) => [l.ouvrir, l])).values()];
      const niveau = part.some((a) => a.niveau === 'expert') ? 'expert' : 'standard';
      const { provider, model, model_parameters } = modelFor(niveau, env);
      const nom = `Pôle ${groupe.nom}${many ? ` ${n}` : ''}`;
      poles.push({
        id: `${PREFIX}pole-${groupe.id}${many ? `-${n}` : ''}`,
        name: nom,
        description: `${part.map((a) => a.nom).join(', ')}.`,
        instructions: [
          catalogue.commun,
          `TU ES LE ${nom.toUpperCase()} : tu réunis l'expertise senior des métiers ci-dessous. Identifie d'abord le ou les métiers concernés par la demande, puis travaille avec leur méthode et leurs normes.`,
          ...part.map((a) => `— ${a.nom} : ${a.expertise}`),
          apps.length ? `TES OUTILS DE TRAVAIL : ${apps.map((l) => `${l.nom} (bureau_ouvrir_application avec « ${l.ouvrir} »)`).join(' ; ')}.` : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
        provider,
        model,
        model_parameters,
        tools: servers.map((name) => `sys__all__sys_mcp_${name}`),
        mcpServerNames: servers,
        conversation_starters: part.slice(0, 4).map((a) => a.exemples[0]),
        category: 'stella-metier',
      });
    }
  }
  return poles;
}

function pick(object, keys) {
  return Object.fromEntries(keys.map((key) => [key, object[key]]));
}

/** Catalogue public (sans les instructions complètes) pour la page Agents. */
function publicCatalogue() {
  const catalogue = loadCatalogue();
  return {
    groupes: catalogue.groupes,
    agents: catalogue.agents.map((entry) => ({
      slug: entry.slug,
      agentId: agentIdOf(entry.slug),
      nom: entry.nom,
      groupe: entry.groupe,
      secteur: entry.secteur ?? null,
      icone: entry.icone,
      niveau: entry.niveau,
      description: entry.description,
      exemples: entry.exemples,
      espace: entry.espace,
      logiciels: entry.logiciels,
      sites: entry.sites,
    })),
  };
}

function findEntry(slug) {
  return loadCatalogue().agents.find((entry) => entry.slug === slug) ?? null;
}

module.exports = { syncBusinessAgents, publicCatalogue, findEntry, definitionOf, poleDefinitions, modelFor, agentIdOf, isBusinessAgent, loadCatalogue };
