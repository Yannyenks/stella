// STELLA — moteur de missions : serveur MCP (stdio).
// Connexion : variable STELLA_POSTGRES_URI (même base que STELLA).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createStore, MissionError, EVIDENCE_TYPES, MISSION_STATES } from './store.mjs';

const connectionString = process.env.STELLA_POSTGRES_URI;
if (!connectionString) {
  console.error('STELLA_POSTGRES_URI manquant');
  process.exit(1);
}

const store = createStore(connectionString);
await store.migrate();

const server = new McpServer(
  { name: 'stella-missions', version: '0.1.0' },
  {
    instructions:
      "Moteur de missions de STELLA. Pour toute demande complexe (plusieurs étapes, plusieurs domaines ou longue durée) : " +
      "1) mission_create avec un plan d'étapes vérifiables ; 2) pour chaque étape prête : step_start, exécution (toi ou un spécialiste), " +
      "evidence_add avec une preuve contrôlée (verified=true), puis step_complete ; 3) mission_complete avec un rapport. " +
      "Le moteur refuse une étape sans preuve vérifiée et une clôture avec des étapes ouvertes. Après une interruption, mission_list puis mission_get pour reprendre.",
  },
);

const ok = (data) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] });
const fail = (error) => ({
  isError: true,
  content: [{ type: 'text', text: error instanceof MissionError ? error.message : `Erreur interne : ${error.message}` }],
});
const run = (fn) => async (args) => {
  try {
    return ok(await fn(args));
  } catch (error) {
    return fail(error);
  }
};

server.registerTool(
  'mission_create',
  {
    title: 'Créer une mission',
    description:
      "Crée une mission persistante avec son objectif, ses critères de réussite et un plan d'étapes ordonnées. " +
      "dependsOn liste les numéros (à partir de 1) des étapes précédentes qui doivent être réussies avant celle-ci. " +
      "agent : spécialiste prévu (Comptable, Commercial, Développeur, Analyste) ou vide pour STELLA.",
    inputSchema: {
      objective: z.string().min(1).max(4000),
      successCriteria: z.array(z.string()).min(1).describe('Critères vérifiables de réussite de la mission'),
      steps: z
        .array(
          z.object({
            title: z.string().min(1),
            instructions: z.string().describe('Consignes précises et critère de réussite de l’étape'),
            agent: z.string().optional(),
            dependsOn: z.array(z.number().int()).optional(),
          }),
        )
        .min(1)
        .max(50),
    },
  },
  run((args) => store.createMission(args)),
);

server.registerTool(
  'mission_list',
  {
    title: 'Lister les missions',
    description: 'Liste les missions récentes avec leur avancement. Utile pour reprendre après une interruption.',
    inputSchema: { status: z.enum(MISSION_STATES).optional() },
  },
  run(({ status }) => store.listMissions({ status })),
);

server.registerTool(
  'mission_get',
  {
    title: 'Détail d’une mission',
    description: "État complet : étapes (avec 'ready' = prête à démarrer), preuves et derniers événements.",
    inputSchema: { missionId: z.number().int() },
  },
  run(({ missionId }) => store.getMission(missionId)),
);

server.registerTool(
  'step_start',
  {
    title: 'Démarrer une étape',
    description: 'Passe une étape en cours. Refusé si ses dépendances ne sont pas réussies (3 tentatives maximum).',
    inputSchema: { stepId: z.number().int() },
  },
  run(async ({ stepId }) => {
    await store.startStep(stepId);
    return `Étape ${stepId} en cours.`;
  }),
);

server.registerTool(
  'evidence_add',
  {
    title: 'Ajouter une preuve',
    description:
      "Enregistre une preuve pour une étape : fichier produit (chemin), commande et sa sortie, test passé, URL consultée, capture, calcul. " +
      'verified=true uniquement si tu as réellement contrôlé la preuve (fichier relu, test exécuté…).',
    inputSchema: {
      stepId: z.number().int(),
      type: z.enum(EVIDENCE_TYPES),
      description: z.string().min(1),
      content: z.string().max(20000).optional(),
      verified: z.boolean(),
    },
  },
  run(async ({ stepId, ...evidence }) => ({ evidenceId: await store.addEvidence(stepId, evidence) })),
);

server.registerTool(
  'step_complete',
  {
    title: 'Valider une étape',
    description: 'Marque une étape réussie. Refusé sans au moins une preuve vérifiée.',
    inputSchema: { stepId: z.number().int(), summary: z.string().min(1) },
  },
  run(async ({ stepId, summary }) => {
    await store.completeStep(stepId, { summary });
    return `Étape ${stepId} réussie.`;
  }),
);

server.registerTool(
  'step_fail',
  {
    title: 'Signaler un échec d’étape',
    description: "Marque l'étape en échec avec la cause ; elle pourra être retentée (step_start) après correction.",
    inputSchema: { stepId: z.number().int(), reason: z.string().min(1) },
  },
  run(async ({ stepId, reason }) => {
    await store.failStep(stepId, { reason });
    return `Étape ${stepId} en échec.`;
  }),
);

server.registerTool(
  'step_block',
  {
    title: 'Bloquer une étape',
    description: "Met l'étape en attente d'une décision ou d'une information de l'utilisateur.",
    inputSchema: { stepId: z.number().int(), reason: z.string().min(1) },
  },
  run(async ({ stepId, reason }) => {
    await store.blockStep(stepId, { reason });
    return `Étape ${stepId} bloquée.`;
  }),
);

server.registerTool(
  'mission_complete',
  {
    title: 'Clôturer une mission',
    description: 'Clôture la mission avec le rapport final. Refusé tant qu’une étape n’est ni réussie ni annulée.',
    inputSchema: { missionId: z.number().int(), report: z.string().min(1) },
  },
  run(async ({ missionId, report }) => {
    await store.completeMission(missionId, { report });
    return `Mission ${missionId} réussie.`;
  }),
);

server.registerTool(
  'mission_cancel',
  {
    title: 'Annuler une mission',
    description: "Annule une mission à la demande de l'utilisateur.",
    inputSchema: { missionId: z.number().int(), reason: z.string().min(1) },
  },
  run(async ({ missionId, reason }) => {
    await store.cancelMission(missionId, { reason });
    return `Mission ${missionId} annulée.`;
  }),
);

await server.connect(new StdioServerTransport());
