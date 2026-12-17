// STELLA — Studio : serveur MCP (stdio) de création d'images (FLUX) et de fichiers bureautiques
// (classeurs Excel, documents Word) livrés directement, sans dépendre d'Office.
// Clés : domaine « image » (NVIDIA_KEY_IMAGE…), lues dans l'environnement ou ~/.stella/cles.env.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createKeyPool } from './keys.mjs';
import { generateImage, imageFileName, FORMATS, QUALITY, StudioError } from './image.mjs';
import { createWorkbook, createDocument, readWorkbook, outputPath, OfficeError } from './bureautique.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = process.env.STELLA_IMAGES_DIR || path.resolve(here, '..', 'workspace', 'images');
const docsDir = process.env.STELLA_DOCUMENTS_DIR || path.resolve(here, '..', 'workspace', 'documents');
const pool = createKeyPool('image');

const server = new McpServer(
  { name: 'stella-studio', version: '0.1.0' },
  {
    instructions:
      'Studio de STELLA : crée ou retouche des images (visuels, illustrations, maquettes, affiches). ' +
      'Rédigez la description en anglais, précise et visuelle (sujet, style, lumière, cadrage) : le modèle la comprend mieux. ' +
      'Pour retoucher ou décliner une image existante, passez son chemin dans « images_source ». ' +
      "Les images sont enregistrées dans l'espace de travail ; donnez le chemin à l'utilisateur. " +
      'LIVRABLES BUREAUTIQUES : creer_tableur produit un classeur Excel (.xlsx) et creer_document un document Word (.docx), ' +
      "prêts à ouvrir, sans avoir besoin d'Excel ni de Word : préférez-les pour livrer un tableau, un devis, un rapport, un contrat.",
  },
);

server.registerTool(
  'creer_image',
  {
    title: 'Créer une image',
    description: "Génère une image (JPEG) à partir d'une description, ou retouche des images existantes. Compter 10 à 40 secondes.",
    inputSchema: {
      description: z.string().min(3).max(2000).describe('Description visuelle détaillée, de préférence en anglais'),
      format: z.enum(Object.keys(FORMATS)).default('carre').describe('carre (1024×1024), paysage (1344×768) ou portrait (768×1344)'),
      qualite: z.enum(Object.keys(QUALITY)).default('soignee').describe('soignee (meilleur rendu) ou rapide (aperçu)'),
      images_source: z.array(z.string()).max(3).default([]).describe("Chemins d'images à retoucher ou à décliner (PNG, JPEG, WebP)"),
    },
  },
  async ({ description, format, qualite, images_source }) => {
    try {
      const t0 = Date.now();
      const image = await generateImage({ prompt: description, format, quality: qualite, sources: images_source }, { pool });
      fs.mkdirSync(outDir, { recursive: true });
      const file = path.join(outDir, imageFileName(description));
      fs.writeFileSync(file, image.buffer);
      const seconds = ((Date.now() - t0) / 1000).toFixed(1);
      return {
        content: [
          { type: 'image', data: image.buffer.toString('base64'), mimeType: image.mimeType },
          { type: 'text', text: `Image ${image.width}×${image.height} créée en ${seconds} s, enregistrée : ${file}` },
        ],
      };
    } catch (error) {
      const message = error instanceof StudioError ? error.message : `Erreur interne : ${error.message}`;
      return { isError: true, content: [{ type: 'text', text: message }] };
    }
  },
);

const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);

server.registerTool(
  'creer_tableur',
  {
    title: 'Créer un classeur Excel',
    description:
      "Crée un fichier Excel (.xlsx) prêt à ouvrir : une ou plusieurs feuilles, première ligne = en-têtes. Une cellule qui commence par « = » est une formule (ex. « =B2*C2 »). " +
      'Les nombres sont mis en forme automatiquement. Le fichier est relu après écriture pour contrôle.',
    inputSchema: {
      nom: z.string().min(1).max(80).describe('Nom du fichier (sans extension)'),
      feuilles: z
        .array(z.object({ nom: z.string().min(1).max(31), lignes: z.array(z.array(cell)).min(1).max(5000), format_nombres: z.string().optional() }))
        .min(1)
        .max(20),
    },
  },
  async ({ nom, feuilles }) => {
    try {
      const file = outputPath(docsDir, nom, '.xlsx');
      await createWorkbook(file, feuilles);
      const check = await readWorkbook(file);
      const lines = check.reduce((n, f) => n + f.lignes.length, 0);
      return { content: [{ type: 'text', text: `Classeur créé : ${file} (${check.length} feuille(s), ${lines} ligne(s), relu et conforme).` }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof OfficeError ? error.message : `Classeur non créé : ${error.message}` }] };
    }
  },
);

server.registerTool(
  'creer_document',
  {
    title: 'Créer un document Word',
    description: 'Crée un document Word (.docx) prêt à ouvrir : titre, sections avec titre, paragraphes et tableau facultatif (première ligne = en-tête).',
    inputSchema: {
      nom: z.string().min(1).max(80).describe('Nom du fichier (sans extension)'),
      titre: z.string().max(200).optional(),
      sections: z
        .array(z.object({ titre: z.string().max(200).optional(), paragraphes: z.array(z.string().max(20000)).default([]), tableau: z.array(z.array(cell)).optional() }))
        .max(200)
        .default([]),
    },
  },
  async ({ nom, titre, sections }) => {
    try {
      const file = outputPath(docsDir, nom, '.docx');
      await createDocument(file, { titre, sections });
      return { content: [{ type: 'text', text: `Document créé : ${file} (${sections.length} section(s)).` }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof OfficeError ? error.message : `Document non créé : ${error.message}` }] };
    }
  },
);

await server.connect(new StdioServerTransport());
