// Lecture des documents scannés (photos de factures, reçus, contrats numérisés) : chaque page est
// lue par Nemotron Parse (NVIDIA). Clé du domaine « documents » : NVIDIA_KEY_DOCUMENTS, dans
// l'environnement ou ~/.stella/cles.env. Sans clé, rien n'est lu : le fichier reste indexé par son nom.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PARSE_URL = 'https://ai.api.nvidia.com/v1/retrieval/nvidia/nemotron-3.5-parse/parse';
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function keyFromFile() {
  try {
    const file = process.env.STELLA_KEYS_FILE || path.join(os.homedir(), '.stella', 'cles.env');
    const line = fs.readFileSync(file, 'utf8').split(/\r?\n/).find((l) => /^\s*NVIDIA_KEY_DOCUMENTS\s*=/.test(l));
    return line?.split('=').slice(1).join('=').trim().replace(/^(['"])(.*)\1$/, '$2') || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Texte lisible à partir de la réponse de Nemotron Parse : les balises de position
 * (<x_0.54><y_0.03>) et de classe (<class_Page-header>) sont retirées, les tableaux LaTeX
 * deviennent des lignes séparées par « | ».
 */
export function cleanParse(content) {
  return String(content ?? '')
    .replace(/<x_[\d.]+><y_[\d.]+>/g, '')
    .replace(/<class_[^>]*>/g, '\n')
    .replace(/\\begin\{tabular\}\{[^}]*\}|\\end\{tabular\}/g, '\n')
    .replace(/\\thead\{([^}]*)\}/g, '$1')
    .replace(/\s*&\s*/g, ' | ')
    .replace(/\\\\/g, '\n')
    .replace(/\\_/g, '_')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Lecteur de scans pour un passage d'indexation : `maxPages` borne le nombre de pages lues
 * (quota NVIDIA et temps), au-delà les fichiers restent indexés par leur nom.
 */
export function createOcr({ key = process.env.NVIDIA_KEY_DOCUMENTS || keyFromFile(), fetchImpl = fetch, maxPages = Number(process.env.STELLA_OCR_MAX_PAGES) || 300, timeoutMs = 120_000 } = {}) {
  let used = 0;
  return {
    get available() {
      return Boolean(key) && used < maxPages;
    },
    get pagesRead() {
      return used;
    },
    /** Lit une page (image PNG ou JPEG). Renvoie le texte, '' si rien n'a pu être lu. */
    async page(buffer, mime) {
      if (!key || used >= maxPages || buffer.length > MAX_IMAGE_BYTES) return '';
      used++;
      const form = new FormData();
      form.append('document', new Blob([buffer], { type: mime }), mime === 'image/png' ? 'page.png' : 'page.jpg');
      form.append('options', new Blob([JSON.stringify({ decoding: { max_output_tokens: 4096 } })], { type: 'application/json' }));
      const response = await fetchImpl(PARSE_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
        body: form,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 429) throw new Error('lecture des scans saturée (429)');
      if (!response.ok) throw new Error(`lecture du scan refusée (${response.status})`);
      return cleanParse((await response.json())?.content);
    },
  };
}

/** Pages d'un PDF rendues en PNG (scans sans texte), 2× la taille d'origine pour la lisibilité. */
export async function renderPdfPages(buffer, { maxPages = 10, scale = 2 } = {}) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { createCanvas } = await import('@napi-rs/canvas');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, verbosity: 0 }).promise;
  const pages = [];
  try {
    for (let i = 1; i <= Math.min(doc.numPages, maxPages); i++) {
      const page = await doc.getPage(i);
      const viewport = page.getViewport({ scale });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      await page.render({ canvasContext: canvas.getContext('2d'), viewport, canvas }).promise;
      pages.push(canvas.toBuffer('image/png'));
      page.cleanup();
    }
  } finally {
    await doc.destroy();
  }
  return pages;
}
