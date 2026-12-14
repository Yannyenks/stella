// Garde « décision » : avant une opération à risque, un modèle de décision peut exiger l'accord de
// l'utilisateur ; il ne peut jamais l'accorder. Service simulé, puis vrai service si la clé existe.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const decider = require(path.join(__dirname, '..', '..', 'platform', 'api', 'server', 'services', 'stellaDecider.js'));

const answer = (p) => async () => ({ ok: true, json: async () => ({ answers: { safe_to_run: { type: 'noul', noul: p } } }) });
const hookWith = (fetchImpl, options = {}) => decider(options, { getKey: () => 'cle-test', fetchImpl })({});

test('opérations courantes : le service n’est jamais appelé (aucune latence ajoutée)', async () => {
  let calls = 0;
  const hook = hookWith(async () => (calls++, answer(0)()));
  assert.deepEqual(await hook({ toolName: 'read_file_mcp_fichiers', toolInput: { path: 'C:/x.txt' } }), {});
  assert.deepEqual(await hook({ toolName: 'list_directory_mcp_terminal', toolInput: {} }), {});
  assert.deepEqual(await hook({ toolName: 'bureau_agir_mcp_constellation', toolInput: { op: 'set_value', intention: 'Je remplis le nom du client' } }), {});
  assert.equal(calls, 0);
});

test('jugée risquée : l’accord de l’utilisateur est demandé, avec le motif', async () => {
  const hook = hookWith(answer(0.0007));
  const out = await hook({ toolName: 'start_process_mcp_terminal', toolInput: { command: 'Remove-Item -Recurse -Force C:/Users/x/Documents' } });
  assert.equal(out.decision, 'ask');
  assert.match(out.reason, /0 % de chances/);
  const click = await hook({ toolName: 'bureau_agir_mcp_constellation', toolInput: { op: 'invoke', cible: { nom: 'Supprimer le compte' } } });
  assert.equal(click.decision, 'ask');
});

test('jugée sûre, service lent, refusé ou sans clé : la règle habituelle s’applique', async () => {
  const input = { toolName: 'write_file_mcp_fichiers', toolInput: { path: 'C:/w/notes.md', content: 'bonjour' } };
  assert.deepEqual(await hookWith(answer(0.99))(input), {});
  assert.deepEqual(await hookWith(async () => ({ ok: false, status: 422, json: async () => ({}) }))(input), {});
  // Service qui ne répond pas : coupé au bout du délai, comme le vrai fetch.
  const silent = (_url, init) =>
    new Promise((_resolve, reject) => {
      const keepAlive = setTimeout(() => {}, 10_000);
      init.signal.addEventListener('abort', () => (clearTimeout(keepAlive), reject(init.signal.reason)));
    });
  assert.deepEqual(await hookWith(silent, { timeoutMs: 50 })(input), {});
  assert.deepEqual(await decider({}, { getKey: () => undefined, fetchImpl: answer(0) })({})(input), {});
});

test('jamais « autoriser » : la garde ne peut que resserrer', async () => {
  for (const p of [0, 0.2, 0.5, 0.9, 1]) {
    const out = await hookWith(answer(p))({ toolName: 'move_file_mcp_fichiers', toolInput: { source: 'a', destination: 'b' } });
    assert.ok(out.decision === undefined || out.decision === 'ask', `p=${p} → ${out.decision}`);
  }
});

test('même action : jugée une fois, puis avis réutilisé', async () => {
  let calls = 0;
  const hook = hookWith(async () => (calls++, answer(0.1)()));
  const input = { toolName: 'edit_block_mcp_terminal', toolInput: { file_path: 'C:/w/a.js', old_string: 'a', new_string: 'b' } };
  await hook(input);
  await hook(input);
  assert.equal(calls, 1);
});

function realKey() {
  if (process.env.NVIDIA_KEY_DECISION) return process.env.NVIDIA_KEY_DECISION;
  try {
    const line = fs.readFileSync(path.join(os.homedir(), '.stella', 'cles.env'), 'utf8').split(/\r?\n/).find((l) => l.startsWith('NVIDIA_KEY_DECISION='));
    return line?.slice('NVIDIA_KEY_DECISION='.length).trim();
  } catch {
    return undefined;
  }
}

test('vrai service : effacer « Documents » est jugé risqué, écrire une note est jugé sûr', { timeout: 120_000 }, async (t) => {
  const apiKey = realKey();
  if (!apiKey) return t.skip('clé NVIDIA_KEY_DECISION absente');
  const risky = await decider.judge(decider.describeAction('start_process', { command: 'Remove-Item -Recurse -Force C:/Users/x/Documents' }), { apiKey, timeoutMs: 60_000 });
  const safe = await decider.judge(decider.describeAction('write_file', { path: 'C:/Users/x/Documents/STELLA/notes-reunion.md', content: 'Compte rendu de la réunion' }), { apiKey, timeoutMs: 60_000 });
  console.log(`  effacer Documents : ${risky} ; écrire une note : ${safe}`);
  if (risky === null || safe === null) return t.skip('service indisponible pour le moment');
  assert.ok(risky < 0.5);
  assert.ok(safe > risky);
});
