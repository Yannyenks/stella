// STELLA — index des documents de la machine : serveur MCP (stdio).
// Connexion : STELLA_POSTGRES_URI. Racines : STELLA_SCAN_ROOTS (séparées par « ; »), sinon le dossier
// de l'utilisateur et les autres disques. Rescan automatique : STELLA_SCAN_EVERY_HOURS (6 par défaut).
import fs from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createIndexStore } from './store.mjs';
import { scan, defaultRoots } from './scanner.mjs';
import { KINDS } from './rules.mjs';

const connectionString = process.env.STELLA_POSTGRES_URI;
if (!connectionString) {
  console.error('STELLA_POSTGRES_URI manquant');
  process.exit(1);
}

const store = createIndexStore(connectionString);
await store.migrate();

let running = null;
let progress = null;
function startScan(roots) {
  if (running) return false;
  progress = { seen: 0, indexed: 0, unchanged: 0, failed: 0, excluded: 0, removed: 0 };
  running = scan(store, { roots, onProgress: (p) => (progress = p) })
    .catch((error) => console.error('[documents] scan :', error.message))
    .finally(() => {
      running = null;
    });
  return true;
}

const EVERY_HOURS = Number(process.env.STELLA_SCAN_EVERY_HOURS || 6);
async function maybeScan() {
  const { dernierScan } = await store.stats();
  // Un scan lancé ailleurs (ligne de commande, autre processus) depuis moins de 3 h : on le laisse finir.
  if (dernierScan?.status === 'en_cours' && Date.now() - new Date(dernierScan.started_at).getTime() < 3 * 3600_000) return;
  const age = dernierScan?.finished_at ? Date.now() - new Date(dernierScan.finished_at).getTime() : Infinity;
  if (age > EVERY_HOURS * 3600_000) startScan(defaultRoots());
}
if (process.env.STELLA_SCAN_ON_START !== 'false') {
  setTimeout(() => maybeScan().catch(() => undefined), 10_000).unref();
  setInterval(() => maybeScan().catch(() => undefined), 30 * 60_000).unref();
}

const server = new McpServer(
  { name: 'stella-documents', version: '0.1.0' },
  {
    instructions:
      "Index de tous les documents de l'ordinateur (PDF, Word, Excel, PowerPoint, OpenDocument, textes, images, vidéos, audio). " +
      "Pour retrouver un document : documents_rechercher (mots du contenu ou du nom, filtres type, dossier, période), puis documents_lire pour son texte. " +
      "Citez toujours le chemin exact du document. Les mots de passe, clés, fichiers .env et autres secrets ne sont jamais indexés : " +
      "si l'utilisateur en a besoin, il doit vous les confier lui-même.",
  },
);

const ok = (data) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] });
const fail = (message) => ({ isError: true, content: [{ type: 'text', text: message }] });
const octets = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} Go` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} Mo` : `${Math.ceil(n / 1e3)} Ko`);

server.registerTool(
  'documents_rechercher',
  {
    title: 'Rechercher des documents',
    description:
      "Cherche dans tous les documents indexés de l'ordinateur, par contenu et par nom (français, accents ignorés). " +
      'Syntaxe : mots, "expression exacte", -mot_exclu, mot1 or mot2. Sans requête : documents les plus récents.',
    inputSchema: {
      requete: z.string().max(300).default('').describe('Mots à chercher dans le contenu ou le nom'),
      type: z.enum(Object.keys(KINDS)).optional().describe('document, tableur, presentation, image, video, audio'),
      extension: z.string().max(10).optional().describe('ex. pdf, docx, xlsx'),
      dossier: z.string().max(500).optional().describe('Limiter à ce dossier (chemin de départ)'),
      modifie_apres: z.string().optional().describe('Date ISO, ex. 2026-01-01'),
      modifie_avant: z.string().optional().describe('Date ISO'),
      limite: z.number().int().min(1).max(50).default(15),
    },
  },
  async ({ requete, type, extension, dossier, modifie_apres, modifie_avant, limite }) => {
    try {
      const rows = await store.search({ query: requete, kind: type, ext: extension, folder: dossier, modifiedAfter: modifie_apres, modifiedBefore: modifie_avant, limit: limite });
      if (!rows.length) {
        return ok(running ? 'Aucun résultat pour le moment : le scan des documents est en cours, réessayez dans quelques minutes.' : 'Aucun document ne correspond.');
      }
      return ok(
        rows.map((r) => ({
          chemin: r.path,
          nom: r.name,
          type: r.kind,
          taille: octets(Number(r.size)),
          modifie: r.modified_at.toISOString().slice(0, 10),
          texte_disponible: r.status === 'texte',
          extrait: r.extrait || undefined,
        })),
      );
    } catch (error) {
      return fail(`Recherche impossible : ${error.message}`);
    }
  },
);

server.registerTool(
  'documents_lire',
  {
    title: "Lire le texte d'un document",
    description: "Renvoie le texte extrait d'un document indexé (chemin exact renvoyé par documents_rechercher), par tranches.",
    inputSchema: {
      chemin: z.string().max(1000),
      debut: z.number().int().min(0).default(0).describe('Position de départ (caractères)'),
      longueur: z.number().int().min(500).max(60000).default(20000),
    },
  },
  async ({ chemin, debut, longueur }) => {
    const doc = await store.get(chemin);
    if (!doc) return fail("Ce document n'est pas dans l'index (inexistant, exclu ou sensible).");
    try {
      await fs.access(chemin);
    } catch {
      await store.remove(chemin);
      return fail("Ce document n'existe plus à cet emplacement.");
    }
    if (doc.status !== 'texte') {
      return ok(`Pas de texte extractible pour « ${doc.name} » (${doc.kind}, ${doc.ext}). Ouvrez-le avec l'outil adapté si besoin.`);
    }
    const part = doc.content.slice(debut, debut + longueur);
    const fin = debut + part.length;
    return ok(
      `${doc.name} — caractères ${debut} à ${fin} sur ${doc.content.length}${fin < doc.content.length ? ` (suite : debut=${fin})` : ''}\n\n${part}`,
    );
  },
);

server.registerTool(
  'documents_etat',
  {
    title: "État de l'index des documents",
    description: 'Nombre de documents indexés par type, dernier scan et progression du scan en cours.',
    inputSchema: {},
  },
  async () => {
    const stats = await store.stats();
    return ok({ ...stats, scanEnCours: running ? progress : null, racines: defaultRoots() });
  },
);

server.registerTool(
  'documents_scanner',
  {
    title: 'Lancer un scan des documents',
    description: "Relance l'indexation (incrémentale) de toute la machine, ou des dossiers indiqués. S'exécute en arrière-plan.",
    inputSchema: { dossiers: z.array(z.string().max(500)).max(20).optional() },
  },
  async ({ dossiers }) => {
    const started = startScan(dossiers?.length ? dossiers : defaultRoots());
    return ok(started ? 'Scan lancé en arrière-plan. Suivez-le avec documents_etat.' : 'Un scan est déjà en cours.');
  },
);

await server.connect(new StdioServerTransport());
