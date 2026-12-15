// Lecture des scans : photos et PDF sans texte lus par Nemotron Parse (simulé, puis réel si la clé existe).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanParse, createOcr, renderPdfPages } from '../ocr.mjs';
import { extractText } from '../extract.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-ocr-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** PDF d'une page sans aucun texte (un rectangle dessiné) : ce qu'on obtient en scannant un papier. */
function scannedPdf() {
  const stream = '0 0 0.6 rg 72 500 300 150 re f';
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

const fakeFetch = (content, seen = []) => async (_url, init) => {
  const doc = init.body.get('document');
  seen.push({ type: doc.type, head: Buffer.from(await doc.arrayBuffer()).subarray(0, 4).toString('hex'), auth: init.headers.Authorization });
  return { ok: true, status: 200, json: async () => ({ content }) };
};

test('réponse nettoyée : balises de position et de classe retirées, tableaux lisibles', () => {
  const raw = '<x_0.54><y_0.03>**Facture n°482**<x_0.93><y_0.05><class_Page-header>\n<x_0.07><y_0.09>\\begin{tabular}{cc}\n\\thead{Article} & \\thead{Montant}\\\\\nCiment & 750 000\\\\\n\\end{tabular}';
  const text = cleanParse(raw);
  assert.doesNotMatch(text, /<x_|<y_|<class_|\\begin/);
  assert.match(text, /\*\*Facture n°482\*\*/);
  assert.match(text, /Article \| Montant/);
  assert.match(text, /Ciment \| 750 000/);
});

test('photo de facture : lue si la lecture des scans est disponible, sinon indexée par son nom', async () => {
  const file = path.join(dir, 'facture.jpg');
  fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
  const seen = [];
  const ocr = createOcr({ key: 'cle-test', fetchImpl: fakeFetch('<x_0.1><y_0.1>Facture 482 — total 750 000 FCFA', seen) });
  assert.equal(await extractText(file, 'jpg', 7, { ocr }), 'Facture 482 — total 750 000 FCFA');
  assert.deepEqual(seen[0], { type: 'image/jpeg', head: 'ffd8ffe0', auth: 'Bearer cle-test' });
  assert.equal(await extractText(file, 'jpg', 7), '', 'sans lecteur : rien');
  assert.equal(await extractText(file, 'jpg', 7, { ocr: createOcr({ key: '' }) }), '', 'sans clé : rien');
});

test('PDF scanné (aucun texte) : pages rendues en PNG puis lues', async () => {
  const file = path.join(dir, 'contrat-signe.pdf');
  const buffer = scannedPdf();
  fs.writeFileSync(file, buffer);
  const pages = await renderPdfPages(buffer);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].subarray(0, 4).toString('hex'), '89504e47', 'image PNG');
  const seen = [];
  const ocr = createOcr({ key: 'cle-test', fetchImpl: fakeFetch('Contrat de bail commercial — Douala', seen) });
  assert.match(await extractText(file, 'pdf', buffer.length, { ocr }), /Contrat de bail commercial/);
  assert.equal(seen[0].type, 'image/png');
});

test('budget de pages par passage : au-delà, plus aucune lecture', async () => {
  const ocr = createOcr({ key: 'cle-test', maxPages: 1, fetchImpl: fakeFetch('page') });
  assert.equal(ocr.available, true);
  await ocr.page(Buffer.from([0xff, 0xd8]), 'image/jpeg');
  assert.equal(ocr.available, false);
  assert.equal(await ocr.page(Buffer.from([0xff, 0xd8]), 'image/jpeg'), '');
  assert.equal(ocr.pagesRead, 1);
});

test('vrai service : une page technique est lue', { timeout: 180_000 }, async (t) => {
  const ocr = createOcr();
  if (!ocr.available) return t.skip('clé NVIDIA_KEY_DOCUMENTS absente');
  const image = Buffer.from(await (await fetch('https://assets.ngc.nvidia.com/products/api-catalog/nemoretriever-parse/example_1.jpg')).arrayBuffer());
  const t0 = Date.now();
  const text = await ocr.page(image, 'image/jpeg');
  console.log(`  page lue en ${Date.now() - t0} ms : ${text.length} caractères`);
  assert.match(text, /CUDA/);
});
