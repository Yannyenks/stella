// Routage par difficulté : demandes simples au modèle rapide, le reste au principal (avec relève).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const services = path.join(__dirname, '..', '..', 'platform', 'api', 'server', 'services');
const { difficulty } = require(path.join(services, 'stellaRouting.js'));
const brain = require(path.join(services, 'stellaBrain.js'));

test('difficulté estimée sans appel de modèle', () => {
  for (const text of ['Bonjour Stella', 'merci !', 'Ouvre Excel', 'Quelle heure est-il à Douala ?', 'ferme la fenêtre']) {
    assert.equal(difficulty({ text }), 'simple', text);
  }
  for (const text of [
    'Analyse les ventes de novembre et propose un plan d’action',
    'Écris un script Python qui renomme mes factures',
    'Calcule la marge brute par produit',
    'Vérifie ce contrat au regard du droit OHADA',
    'Pour chaque client en retard, prépare une relance',
  ]) {
    assert.equal(difficulty({ text }), 'complexe', text);
  }
  assert.equal(difficulty({ text: 'Bonjour', files: [{ file_id: 'f' }] }), 'complexe', 'document joint');
  assert.equal(difficulty({ text: 'x '.repeat(400) }), 'complexe', 'longue consigne');
  assert.equal(difficulty({ text: 'Peux-tu regarder ma boîte mail et me dire ce qui est urgent aujourd’hui ?' }), 'standard');
});

test('demande simple → modèle rapide ; sinon principal ; rapide en panne → principal', async () => {
  const stella = { id: 'agent_stella', provider: 'anthropic', model: 'claude-opus-5-5', model_parameters: {} };
  const chosen = {
    endpoint: 'NVIDIA',
    model: 'nvidia/nemotron-3-ultra-550b-a55b',
    fallbacks: [],
    rapide: { endpoint: 'NVIDIA', model: 'nvidia/nemotron-rapide-test' },
  };
  const req = (text) => ({ user: { id: 'r1' }, body: { text }, config: { modelSpecs: { list: [{ preset: { endpoint: 'agents', agent_id: 'agent_stella' } }] } } });
  const getBrain = async () => chosen;

  const quick = await brain.applyBrain(req('Ouvre Excel'), stella, { getBrain });
  assert.equal(quick.model, 'nvidia/nemotron-rapide-test');
  assert.equal(quick.stellaLevel, 'simple');
  const deep = await brain.applyBrain(req('Analyse la trésorerie du trimestre'), stella, { getBrain });
  assert.equal(deep.model, 'nvidia/nemotron-3-ultra-550b-a55b');
  assert.equal(deep.stellaLevel, 'complexe');

  brain.reportBrainFailure(quick, Object.assign(new Error('model not found'), { status: 404 }));
  const after = await brain.applyBrain(req('Ouvre Excel'), stella, { getBrain });
  assert.equal(after.model, 'nvidia/nemotron-3-ultra-550b-a55b', 'rapide en panne : le principal répond');
});
