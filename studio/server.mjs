// STELLA — Studio : serveur MCP (stdio) de création et de retouche d'images.
// Clés : domaine « image » (NVIDIA_KEY_IMAGE…), lues dans l'environnement ou ~/.stella/cles.env.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createKeyPool } from './keys.mjs';
import { generateImage, imageFileName, FORMATS, QUALITY, StudioError } from './image.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = process.env.STELLA_IMAGES_DIR || path.resolve(here, '..', 'workspace', 'images');
const pool = createKeyPool('image');

const server = new McpServer(
  { name: 'stella-studio', version: '0.1.0' },
  {
    instructions:
      'Studio de STELLA : crée ou retouche des images (visuels, illustrations, maquettes, affiches). ' +
      'Rédigez la description en anglais, précise et visuelle (sujet, style, lumière, cadrage) : le modèle la comprend mieux. ' +
      'Pour retoucher ou décliner une image existante, passez son chemin dans « images_source ». ' +
      "Les images sont enregistrées dans l'espace de travail ; donnez le chemin à l'utilisateur.",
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

await server.connect(new StdioServerTransport());
