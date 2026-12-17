// STELLA — fichiers bureautiques livrés directement (sans Office) : classeurs Excel (.xlsx) avec
// formules et mise en forme, documents Word (.docx) avec titres, paragraphes et tableaux.
// Un agent livre ainsi un livrable prêt à ouvrir, même si Excel ou Word manque ou est bloqué.
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { AlignmentType, Document, HeadingLevel, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from 'docx';

export class OfficeError extends Error {}

const VIOLET = 'FF5B21B6';
const SAFE_NAME = /[^\p{L}\p{N} _.,()-]+/gu;

/** Nom de fichier sûr, avec l'extension voulue, dans le dossier de sortie (jamais ailleurs). */
export function outputPath(dir, name, ext) {
  const base =
    String(name || 'document')
      .replace(SAFE_NAME, ' ')
      .replace(/^[\s.]+/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'document';
  const file = path.join(dir, base.toLowerCase().endsWith(ext) ? base : `${base}${ext}`);
  const rel = path.relative(dir, file);
  if (!rel || rel.split(path.sep)[0] === '..' || path.isAbsolute(rel)) throw new OfficeError('Nom de fichier invalide.');
  fs.mkdirSync(dir, { recursive: true });
  return file;
}

/** Valeur de cellule : « =… » devient une formule, un nombre reste un nombre. */
function cellValue(v) {
  if (typeof v === 'string' && v.startsWith('=')) return { formula: v.slice(1) };
  if (typeof v === 'string' && /^-?\d+([.,]\d+)?$/.test(v.trim())) return Number(v.replace(',', '.'));
  return v ?? null;
}

/**
 * Classeur Excel : une ou plusieurs feuilles ; la première ligne de chaque feuille est l'en-tête
 * (gras, fond violet). Les nombres sont formatés « # ##0 » ; les colonnes s'ajustent au contenu.
 */
export async function createWorkbook(file, feuilles) {
  if (!Array.isArray(feuilles) || !feuilles.length) throw new OfficeError('Au moins une feuille est nécessaire.');
  const book = new ExcelJS.Workbook();
  book.creator = 'STELLA';
  book.created = new Date();
  for (const feuille of feuilles) {
    const sheet = book.addWorksheet(String(feuille.nom || 'Feuille').slice(0, 31));
    (feuille.lignes ?? []).forEach((ligne, r) => {
      const row = sheet.addRow((ligne ?? []).map(cellValue));
      if (r === 0) {
        row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        row.eachCell((cell) => {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: VIOLET } };
        });
      } else {
        row.eachCell((cell) => {
          if (typeof cell.value === 'number' || (cell.value && typeof cell.value === 'object' && 'formula' in cell.value)) {
            cell.numFmt = feuille.format_nombres || '# ##0';
          }
        });
      }
    });
    sheet.columns.forEach((column, i) => {
      const widths = (feuille.lignes ?? []).map((l) => String(l?.[i] ?? '').length);
      column.width = Math.min(60, Math.max(10, ...widths) + 2);
    });
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
  }
  await book.xlsx.writeFile(file);
  return { file, feuilles: feuilles.length };
}

/** Relit un classeur (contrôle après écriture) : valeurs calculées ou formules de chaque feuille. */
export async function readWorkbook(file) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(file);
  return book.worksheets.map((sheet) => ({
    nom: sheet.name,
    lignes: sheet.getSheetValues().slice(1).map((row) => (row ?? []).slice(1).map((v) => (v && typeof v === 'object' && 'formula' in v ? `=${v.formula}` : v))),
  }));
}

/** Document Word : titre, sections (titre, paragraphes, tableau facultatif avec en-tête). */
export async function createDocument(file, { titre, sections = [] }) {
  const children = [];
  if (titre) children.push(new Paragraph({ text: titre, heading: HeadingLevel.TITLE, alignment: AlignmentType.CENTER }));
  for (const section of sections) {
    if (section.titre) children.push(new Paragraph({ text: section.titre, heading: HeadingLevel.HEADING_1 }));
    for (const texte of section.paragraphes ?? []) children.push(new Paragraph({ children: [new TextRun(String(texte))], spacing: { after: 120 } }));
    if (Array.isArray(section.tableau) && section.tableau.length) {
      children.push(
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: section.tableau.map(
            (ligne, r) =>
              new TableRow({
                children: (ligne ?? []).map(
                  (v) => new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: String(v ?? ''), bold: r === 0 })] })] }),
                ),
              }),
          ),
        }),
      );
      children.push(new Paragraph(''));
    }
  }
  if (!children.length) throw new OfficeError('Document vide : donnez un titre ou au moins une section.');
  const doc = new Document({ creator: 'STELLA', title: titre || 'Document', sections: [{ children }] });
  fs.writeFileSync(file, await Packer.toBuffer(doc));
  return { file, sections: sections.length };
}
