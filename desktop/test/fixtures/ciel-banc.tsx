// Banc d'essai de la vue Constellation : 8 agents, des collaborations, une étoile en attente d'accord.
// Rendu seul (sans la plateforme) pour mesurer les images par seconde dans Electron.
import { createRoot } from 'react-dom/client';
import Ciel from '../../../platform/client/src/components/Stella/Constellation/Ciel';
import type { Star } from '../../../platform/client/src/components/Stella/Constellation/Ciel';

const colors = ['#8b5cf6', '#22d3ee', '#f472b6', '#facc15', '#34d399', '#fb923c', '#60a5fa', '#e879f9'];
const states: Star['state'][] = ['active', 'active', 'waiting', 'active', 'idle', 'failed', 'active', 'done'];
const names = ['stella', 'stella-b1', 'stella-b2', 'stella-b3', 'nova', 'lyra', 'orion', 'vega'];
const stars: Star[] = names.map((id, i) => ({ id, label: id, color: colors[i], state: states[i], intent: `Tâche de test ${i + 1}` }));
const links: Array<[string, string]> = [
  ['stella', 'stella-b1'],
  ['stella', 'stella-b2'],
  ['stella', 'stella-b3'],
  ['stella-b1', 'stella-b2'],
  ['stella-b2', 'stella-b3'],
  ['stella-b1', 'stella-b3'],
];

const host = document.getElementById('racine')!;
createRoot(host).render(<Ciel stars={stars} links={links} selected={null} onSelect={() => undefined} />);
