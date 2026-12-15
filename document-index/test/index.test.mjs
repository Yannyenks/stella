import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { zipSync, strToU8 } from 'fflate';
import * as XLSX from 'xlsx';
import { createIndexStore } from '../store.mjs';
import { scan } from '../scanner.mjs';
import { isSecretFile, hasSecretContent } from '../rules.mjs';

let store, dir;
const write = (rel, data) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
};

function docx(text) {
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
      '_rels/.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
      'word/document.xml': strToU8(`<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`),
    }),
  );
}

function pdf(text) {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stella-docs-'));
  const base = fs.readFileSync(new URL('../../.runtime/pg-url.txt', import.meta.url), 'utf8').trim();
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'stella_documents_test'");
  if (!rowCount) await admin.query('CREATE DATABASE stella_documents_test');
  await admin.end();
  const url = base.replace(/\/[^/?]+(\?|$)/, '/stella_documents_test$1');
  const reset = new pg.Client({ connectionString: url });
  await reset.connect();
  await reset.query('DROP TABLE IF EXISTS doc_files, doc_scans');
  await reset.end();
  store = createIndexStore(url);
  await store.migrate();

  write('Factures/Facture_Orange_novembre.docx', docx('Facturé à Axe Holding : abonnement fibre de 45 000 FCFA, échéance le 30 novembre.'));
  write('Rapports/bilan.pdf', pdf('Bilan annuel des ventes au Cameroun et au Senegal'));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Région', 'Ventes'], ['Douala', 18450000], ['Yaoundé', 14200000]]), 'Novembre');
  write('Ventes/ventes_2026.xlsx', XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
  write('Notes/réunion.txt', 'Compte rendu de la réunion avec le fournisseur de panneaux solaires.');
  write('Photos/mariage_kribi.jpg', Buffer.from([0xff, 0xd8, 0xff]));
  // Éléments sensibles : jamais indexés.
  write('Projet/.env', 'ANTHROPIC_API_KEY=sk-ant-xxxxxxxxxxxxxxxxxxxxxxxxxxxx');
  write('Admin/mots de passe.xlsx', XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
  write('Admin/acces_serveur.txt', 'Connexion au serveur\npassword: Tr0ub4dor&3xyz');
  write('Admin/cle.txt', '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----');
  write('.ssh/notes.txt', 'serveur de production');
  write('code/node_modules/lib/README.md', 'documentation de dépendance');
});
after(async () => {
  await store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('règles : fichiers et contenus sensibles reconnus', () => {
  for (const name of ['.env', '.env.local', 'id_rsa', 'server.pem', 'coffre.kdbx', 'Mots de passe.xlsx', 'passwords.txt', 'wallet.dat', 'codes de secours.pdf']) {
    assert.equal(isSecretFile(name), true, name);
  }
  for (const name of ['rapport.pdf', 'facture.docx', 'photo.jpg']) assert.equal(isSecretFile(name), false, name);
  assert.equal(hasSecretContent('mon texte\npassword = azerty123'), true);
  assert.equal(hasSecretContent('Changez régulièrement votre mot de passe.'), false);
});

test('scan : indexe les documents, ignore secrets, système et dépendances', async () => {
  const result = await scan(store, { roots: [dir], exclude: [], ocr: null });
  assert.equal(result.indexed, 5);
  const { rows } = await store.pool.query('SELECT name, status FROM doc_files ORDER BY name');
  assert.deepEqual(rows.map((r) => r.name), ['bilan.pdf', 'Facture_Orange_novembre.docx', 'mariage_kribi.jpg', 'réunion.txt', 'ventes_2026.xlsx'].sort((a, b) => a.localeCompare(b, 'en')).sort());
  const all = JSON.stringify(rows);
  for (const secret of ['.env', 'mots de passe', 'acces_serveur', 'cle.txt', 'notes.txt', 'README']) assert.ok(!all.includes(secret), secret);
});

test('recherche : contenu Word, PDF et Excel, accents et pluriels ignorés', async () => {
  const facture = await store.search({ query: 'facture fibre' });
  assert.match(facture[0].path, /Facture_Orange/);
  assert.match(facture[0].extrait, /«/);
  assert.match((await store.search({ query: 'senegal ventes' }))[0].path, /bilan\.pdf/);
  assert.match((await store.search({ query: 'Yaounde' }))[0].path, /ventes_2026/);
  assert.match((await store.search({ query: 'reunion fournisseur' }))[0].path, /réunion\.txt/);
});

test('recherche : par nom approché et par type', async () => {
  assert.match((await store.search({ query: 'mariage kribi' }))[0].path, /mariage_kribi/);
  const images = await store.search({ kind: 'image' });
  assert.equal(images.length, 1);
});

test('rescan incrémental : inchangés non relus, supprimés retirés', async () => {
  fs.rmSync(path.join(dir, 'Notes'), { recursive: true });
  write('Factures/Facture_Orange_novembre.docx', docx('Facture rectifiée : abonnement fibre de 50 000 FCFA.'));
  const result = await scan(store, { roots: [dir], exclude: [], ocr: null });
  assert.equal(result.indexed, 1);
  assert.equal(result.unchanged, 3);
  assert.equal(result.removed, 1);
  assert.match((await store.search({ query: 'rectifiée' }))[0].path, /Facture_Orange/);
});

test('une racine de secrets donnée explicitement est refusée', async () => {
  const result = await scan(store, { roots: [path.join(dir, '.ssh')], exclude: [], ocr: null });
  assert.equal(result.seen, 0);
});
