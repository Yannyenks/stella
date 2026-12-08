// Vérifie le serveur MCP de bout en bout, via un vrai client stdio.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const transport = new StdioClientTransport({ command: process.execPath, args: ['server.mjs'], env: { ...process.env } });
const client = new Client({ name: 'smoke', version: '1.0.0' });
await client.connect(transport);
const { tools } = await client.listTools();
console.log('outils:', tools.map((t) => t.name).join(', '));
const created = await client.callTool({ name: 'mission_create', arguments: {
  objective: 'Test de fumée du moteur', successCriteria: ['les règles sont appliquées'],
  steps: [{ title: 'Étape unique', instructions: 'Vérifier le moteur' }] } });
const mission = JSON.parse(created.content[0].text);
console.log('mission créée:', mission.id, mission.status, '| étape prête:', mission.steps[0].ready);
const step = mission.steps[0].id;
await client.callTool({ name: 'step_start', arguments: { stepId: step } });
const refused = await client.callTool({ name: 'step_complete', arguments: { stepId: step, summary: 'sans preuve' } });
console.log('validation sans preuve → refus:', refused.isError === true, '|', refused.content[0].text.slice(0, 60));
await client.callTool({ name: 'evidence_add', arguments: { stepId: step, type: 'test', description: 'test de fumée', verified: true } });
await client.callTool({ name: 'step_complete', arguments: { stepId: step, summary: 'ok' } });
const closed = await client.callTool({ name: 'mission_complete', arguments: { missionId: mission.id, report: 'Test réussi' } });
console.log('clôture:', closed.content[0].text);
const late = await client.callTool({ name: 'mission_cancel', arguments: { missionId: mission.id, reason: 'trop tard' } });
console.log('annulation d’une mission close → refus:', late.isError === true);
await client.close();
