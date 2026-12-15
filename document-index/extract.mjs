// Extraction du texte des documents (PDF, Word, Excel, PowerPoint, OpenDocument, texte, HTML, RTF),
// et des documents scannés (photos, PDF sans texte) quand la lecture des scans est disponible.
import fs from 'node:fs/promises';
import { renderPdfPages } from './ocr.mjs';
import { unzipSync, strFromU8 } from 'fflate';

export const MAX_TEXT = 300_000;
const MAX_BYTES = { pdf: 60e6, default: 30e6 };

const clean = (text) =>
  text
    .replace(/\u0000/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim()
    .slice(0, MAX_TEXT);

const decodeEntities = (s) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));

const xmlText = (xml) => decodeEntities(xml.replace(/<\/(a:p|text:p|text:h|w:p)>/g, '\n').replace(/<[^>]+>/g, ' '));

function decodeText(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer);
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  // Beaucoup de fichiers Windows anciens sont en Windows-1252.
  return (utf8.match(/�/g)?.length ?? 0) > 5 ? new TextDecoder('windows-1252').decode(buffer) : utf8;
}

let pdfjs;
async function pdfText(buffer) {
  pdfjs ??= await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, disableFontFace: true, isEvalSupported: false, verbosity: 0 }).promise;
  const parts = [];
  let size = 0;
  try {
    for (let i = 1; i <= Math.min(doc.numPages, 300) && size < MAX_TEXT; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const text = content.items.map((item) => item.str + (item.hasEOL ? '\n' : ' ')).join('');
      parts.push(text);
      size += text.length;
      page.cleanup();
    }
  } finally {
    await doc.destroy();
  }
  return parts.join('\n');
}

let mammoth;
async function docxText(buffer) {
  mammoth ??= (await import('mammoth')).default;
  return (await mammoth.extractRawText({ buffer })).value;
}

let XLSX;
async function sheetText(buffer) {
  XLSX ??= await import('xlsx');
  const book = XLSX.read(buffer, { type: 'buffer', sheetRows: 3000, cellFormula: false, cellHTML: false });
  return book.SheetNames.map((name) => `# ${name}\n${XLSX.utils.sheet_to_csv(book.Sheets[name], { blankrows: false })}`).join('\n');
}

function zipText(buffer, pick) {
  const files = unzipSync(new Uint8Array(buffer), { filter: (f) => pick(f.name) });
  return Object.keys(files)
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((name) => xmlText(strFromU8(files[name])))
    .join('\n');
}

function rtfText(raw) {
  return raw
    .replace(/\\par[d]?/g, '\n')
    .replace(/\\'([0-9a-f]{2})/gi, (_, h) => Buffer.from([parseInt(h, 16)]).toString('latin1'))
    .replace(/\\u(-?\d+)\??/g, (_, n) => String.fromCharCode(Number(n) < 0 ? Number(n) + 65536 : Number(n)))
    .replace(/\{\\\*[^{}]*\}|\\[a-z]+-?\d* ?|[{}]/gi, '');
}

/** PDF sans texte (scan) : les premières pages sont rendues en images et lues. */
async function scannedPdfText(buffer, ocr) {
  const pages = await renderPdfPages(buffer, { maxPages: 10 });
  const parts = [];
  for (const png of pages) {
    if (!ocr.available) break;
    parts.push(await ocr.page(png, 'image/png'));
  }
  return parts.join('\n\n');
}

/**
 * Renvoie le texte du fichier, ou '' si le format ne s'y prête pas. Lève une erreur si le fichier est illisible.
 * `ocr` (facultatif, voir ocr.mjs) : lecture des photos et des PDF scannés.
 */
export async function extractText(file, ext, size, { ocr } = {}) {
  if (size > (MAX_BYTES[ext] ?? MAX_BYTES.default)) return '';
  const buffer = await fs.readFile(file);
  switch (ext) {
    case 'pdf': {
      const text = clean(await pdfText(buffer));
      // Presque aucun texte : c'est un scan (facture numérisée, contrat signé…).
      if (text.length < 80 && ocr?.available) return clean(`${text}\n${await scannedPdfText(buffer, ocr)}`);
      return text;
    }
    case 'jpg':
    case 'jpeg':
    case 'png':
      return ocr?.available ? clean(await ocr.page(buffer, ext === 'png' ? 'image/png' : 'image/jpeg')) : '';
    case 'docx':
      return clean(await docxText(buffer));
    case 'xlsx':
    case 'xlsm':
    case 'xls':
    case 'ods':
      return clean(await sheetText(buffer));
    case 'pptx':
      return clean(zipText(buffer, (n) => /^ppt\/(slides\/slide\d+|notesSlides\/notesSlide\d+)\.xml$/.test(n)));
    case 'odt':
    case 'odp':
      return clean(zipText(buffer, (n) => n === 'content.xml'));
    case 'rtf':
      return clean(rtfText(buffer.toString('latin1')));
    case 'html':
    case 'htm':
      return clean(decodeEntities(decodeText(buffer).replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')));
    case 'txt':
    case 'md':
    case 'csv':
    case 'tsv':
      return clean(decodeText(buffer));
    default:
      return '';
  }
}
