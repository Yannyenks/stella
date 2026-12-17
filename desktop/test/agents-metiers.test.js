// Agents métiers : catalogue complet et cohérent avec la configuration, l'interface et les modèles.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const catalogue = require(path.join(root, 'agents-metiers', 'catalogue.json'));
const agents = require(path.join(root, 'platform', 'api', 'server', 'services', 'stellaAgents.js'));
const yaml = require(path.join(root, 'platform', 'node_modules', 'js-yaml'));
const config = yaml.load(fs.readFileSync(path.join(root, 'platform', 'librechat.yaml'), 'utf8'));
const icons = fs.readFileSync(path.join(root, 'platform', 'client', 'src', 'components', 'Stella', 'Agents', 'icons.tsx'), 'utf8');

test('chaque domaine est couvert, chaque agent est complet et unique', () => {
  assert.ok(catalogue.agents.length >= 50, `${catalogue.agents.length} agents`);
  const groupes = new Set(catalogue.groupes.map((g) => g.id));
  const slugs = new Set();
  for (const a of catalogue.agents) {
    assert.match(a.slug, /^[a-z0-9-]+$/, a.slug);
    assert.ok(!slugs.has(a.slug), `doublon ${a.slug}`);
    slugs.add(a.slug);
    assert.ok(groupes.has(a.groupe), `${a.slug} : domaine ${a.groupe}`);
    assert.ok(['rapide', 'standard', 'expert'].includes(a.niveau), `${a.slug} : niveau ${a.niveau}`);
    assert.ok(a.expertise.length > 250, `${a.slug} : expertise trop courte`);
    assert.ok(a.exemples.length >= 3, `${a.slug} : exemples`);
    assert.ok(a.espace.length >= 2, `${a.slug} : espace`);
    for (const l of a.logiciels) assert.match(l.ouvrir, /^[a-z]+(\.exe)?$/, `${a.slug} : ${l.ouvrir}`);
    for (const s of a.sites) assert.match(s.url, /^https:\/\//, `${a.slug} : ${s.url}`);
  }
  for (const g of groupes) assert.ok(catalogue.agents.some((a) => a.groupe === g), `domaine vide : ${g}`);
});

test('les outils de chaque agent existent dans la configuration, ses icônes dans l’interface', () => {
  const servers = new Set(Object.keys(config.mcpServers));
  for (const a of catalogue.agents) {
    for (const outil of a.outils) assert.ok(servers.has(outil), `${a.slug} : serveur d’outils inconnu « ${outil} »`);
    assert.ok(icons.includes(`'${a.icone}'`) || icons.includes(`  ${a.icone}:`), `${a.slug} : icône « ${a.icone} » absente de l’interface`);
  }
});

test('instructions de niveau senior : méthode commune, vérification, métier et logiciels', () => {
  const servers = new Set(Object.keys(config.mcpServers));
  const entry = catalogue.agents.find((a) => a.slug === 'comptable');
  const def = agents.definitionOf(entry, catalogue, servers, {});
  assert.equal(def.id, 'agent_metier_comptable');
  assert.match(def.instructions, /meilleurs seniors/);
  assert.match(def.instructions, /VÉRIFIER/);
  assert.match(def.instructions, /SYSCOHADA/);
  assert.match(def.instructions, /bureau_ouvrir_application avec « excel\.exe »/);
  assert.deepEqual(def.mcpServerNames, ['fichiers', 'documents', 'constellation', 'studio']);
  assert.match(def.instructions, /creer_tableur/, 'livrables en fichiers');
  assert.ok(def.conversation_starters.length >= 3);
  // Un serveur non configuré n'est jamais attribué.
  assert.deepEqual(agents.definitionOf(entry, catalogue, new Set(['fichiers']), {}).tools, ['sys__all__sys_mcp_fichiers']);
});

test('modèle selon le niveau : Qwen 4 via NVIDIA si la clé existe, sinon Claude', () => {
  const nvidia = { NVIDIA_KEY_RAISONNEMENT: 'x' };
  assert.deepEqual(
    [agents.modelFor('rapide', nvidia).provider, agents.modelFor('expert', nvidia).provider],
    ['NVIDIA-rapide', 'NVIDIA'],
  );
  assert.equal(agents.modelFor('expert', nvidia).model_parameters.maxContextTokens, 262144);
  assert.deepEqual(
    ['rapide', 'standard', 'expert'].map((n) => agents.modelFor(n, {}).model),
    ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'],
  );
  assert.equal(agents.modelFor('expert', { NVIDIA_KEY_RAISONNEMENT: 'x', STELLA_AGENTS_FOURNISSEUR: 'anthropic' }).provider, 'anthropic');
});

test('catalogue public : sans instructions internes, avec l’identifiant de chaque agent', () => {
  const pub = agents.publicCatalogue();
  assert.equal(pub.agents.length, catalogue.agents.length);
  assert.ok(pub.agents.every((a) => a.agentId.startsWith('agent_metier_') && !('expertise' in a) && !('instructions' in a)));
});

test('délégation : Stella passe par les pôles, jamais au-delà de la limite de 50 sous-agents', () => {
  const servers = new Set(Object.keys(config.mcpServers));
  const poles = agents.poleDefinitions(catalogue, servers, {});
  const seed = require(path.join(root, 'desktop', 'seed', 'agents.json')).find((a) => a.name === 'STELLA');
  const graph = new Set([seed.id, ...(seed.subagents?.agent_ids ?? []), ...poles.map((p) => p.id)]);
  assert.ok(graph.size < 50, `${graph.size} agents dans le graphe de Stella`);
  // Chaque agent du catalogue est couvert par un pôle, avec son expertise.
  for (const a of catalogue.agents) {
    assert.ok(poles.some((p) => p.instructions.includes(a.expertise.slice(0, 60))), `${a.slug} sans pôle`);
  }
  assert.ok(poles.every((p) => p.id.startsWith('agent_metier_pole-')));
});
