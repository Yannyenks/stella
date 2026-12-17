// Studio : réserve de clés par domaine, relève sur saturation, filtre de NVIDIA, noms de fichiers.
// Service d'images simulé (aucun appel réel, aucune clé réelle).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createKeyPool, readKeysFile } from '../keys.mjs';
import { generateImage, imageFileName, StudioError } from '../image.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-studio-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const keysFile = path.join(dir, 'cles.env');
fs.writeFileSync(keysFile, '# clés de test\nNVIDIA_KEY_IMAGE=k1\nNVIDIA_KEY_IMAGE_3=k3\nNVIDIA_KEY_IMAGE_2="k2"\nNVIDIA_KEY_CODE=c1\n');

const reply = (status, json) => ({ ok: status < 400, status, json: async () => json, text: async () => JSON.stringify(json) });
const success = reply(200, { artifacts: [{ base64: Buffer.from('jpeg').toString('base64'), finishReason: 'SUCCESS' }] });

test('clés rangées par domaine, dans l’ordre, tour à tour', () => {
  assert.equal(readKeysFile(keysFile).NVIDIA_KEY_IMAGE_2, 'k2', 'guillemets retirés');
  const pool = createKeyPool('image', { env: {}, file: keysFile });
  assert.equal(pool.size, 3);
  assert.deepEqual([pool.next(), pool.next(), pool.next(), pool.next()], ['k1', 'k2', 'k3', 'k1']);
  assert.equal(createKeyPool('code', { env: {}, file: keysFile }).size, 1);
  assert.equal(createKeyPool('vision', { env: {}, file: keysFile }).next(), null);
});

test('clé saturée : la suivante prend le relais, la saturée se repose', async () => {
  const pool = createKeyPool('image', { env: {}, file: keysFile });
  const used = [];
  const fetchImpl = async (_url, init) => {
    const key = init.headers.Authorization.slice(7);
    used.push(key);
    return key === 'k1' ? reply(429, {}) : success;
  };
  const image = await generateImage({ prompt: 'a calm office', format: 'paysage' }, { pool, fetchImpl });
  assert.equal(image.buffer.toString(), 'jpeg');
  assert.equal(image.width, 1344);
  assert.deepEqual(used, ['k1', 'k2']);
  await generateImage({ prompt: 'again' }, { pool, fetchImpl });
  assert.notEqual(used.at(-1), 'k1', 'k1 au repos');
});

test('filtre de NVIDIA : une nouvelle tentative, puis un refus clair', async () => {
  const pool = createKeyPool('image', { env: {}, file: keysFile });
  const filtered = reply(200, { artifacts: [{ base64: '', finishReason: 'CONTENT_FILTERED' }] });
  let calls = 0;
  const flaky = async () => (++calls === 1 ? filtered : success);
  assert.equal((await generateImage({ prompt: 'logo' }, { pool, fetchImpl: flaky })).buffer.toString(), 'jpeg');
  await assert.rejects(generateImage({ prompt: 'logo' }, { pool, fetchImpl: async () => filtered }), (e) => e instanceof StudioError && /filtre/.test(e.message));
});

test('sans clé, format inconnu, image source : messages compréhensibles', async () => {
  const empty = createKeyPool('image', { env: {}, file: path.join(dir, 'absent.env') });
  await assert.rejects(generateImage({ prompt: 'x' }, { pool: empty }), /Aucune clé NVIDIA/);
  const pool = createKeyPool('image', { env: {}, file: keysFile });
  await assert.rejects(generateImage({ prompt: 'x', format: 'cinema' }, { pool }), /Format inconnu/);
  await assert.rejects(generateImage({ prompt: 'x', sources: [path.join(dir, 'absente.png')] }, { pool }), /introuvable/);
  const png = path.join(dir, 'logo.png');
  fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  let sent;
  await generateImage({ prompt: 'make it violet', sources: [png] }, { pool, fetchImpl: async (_u, init) => ((sent = JSON.parse(init.body)), success) });
  assert.match(sent.image[0], /^data:image\/png;base64,/);
});

test('« violet » (pris pour un prénom par le filtre) devient « purple »', async () => {
  const pool = createKeyPool('image', { env: {}, file: keysFile });
  let sent;
  await generateImage({ prompt: 'A Violet logo with violets' }, { pool, fetchImpl: async (_u, init) => ((sent = JSON.parse(init.body)), success) });
  assert.equal(sent.prompt, 'A purple logo with purple');
});

test('nom de fichier lisible, sans accents ni caractères spéciaux', () => {
  assert.equal(imageFileName('Bureau à Douala, au coucher du soleil !', new Date('2026-12-14T18:30:00Z')), '2026-12-14-1830-bureau-a-douala-au-coucher-du-soleil.jpg');
});

test('classeur Excel sans Office : en-têtes, nombres, formules, relu après écriture', async () => {
  const { createWorkbook, readWorkbook, outputPath } = await import('../bureautique.mjs');
  const file = outputPath(dir, 'Amortissement véhicule', '.xlsx');
  await createWorkbook(file, [
    {
      nom: 'Tableau',
      lignes: [
        ['Année', 'Dotation', 'Cumul', 'Valeur nette'],
        [1, 3600000, 3600000, 14400000],
        [2, 3600000, '=C2+B3', '=18000000-C3'],
      ],
    },
  ]);
  const [sheet] = await readWorkbook(file);
  assert.equal(sheet.nom, 'Tableau');
  assert.deepEqual(sheet.lignes[0], ['Année', 'Dotation', 'Cumul', 'Valeur nette']);
  assert.equal(sheet.lignes[1][1], 3600000);
  assert.equal(sheet.lignes[2][2], '=C2+B3');
  assert.equal(fs.readFileSync(file).subarray(0, 2).toString(), 'PK', 'vrai fichier .xlsx');
});

test('document Word sans Office, et nom de fichier qui ne sort jamais du dossier', async () => {
  const { createDocument, outputPath } = await import('../bureautique.mjs');
  const file = outputPath(dir, 'Contrat de prestation', '.docx');
  await createDocument(file, { titre: 'Contrat', sections: [{ titre: 'Article 1', paragraphes: ['Objet du contrat.'], tableau: [['Prestation', 'Prix'], ['Audit', '2 000 000']] }] });
  assert.equal(fs.readFileSync(file).subarray(0, 2).toString(), 'PK');
  const escaped = outputPath(dir, '../../Windows/system32/x', '.docx');
  assert.ok(escaped.startsWith(dir), escaped);
});
