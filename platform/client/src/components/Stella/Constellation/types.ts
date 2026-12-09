/** Données partagées par les vues du tableau de bord Constellation. */
export type AgentWindow = { window: number; title: string; app: string; screen: string };
export type Agent = { agent: string; windows: AgentWindow[]; intent: string; status: string; at_ms: number; actions: number };
export type Overview = { available: boolean; agents: Agent[]; screens: { id: string; kind: string }[] };
export type MoveWindow = (args: { window: number; screen: string; takeover?: boolean }) => void;
export type Permission = { id: string; agent: string; createdMs: number; reason: string; intent?: string; app?: string; op?: string; external: boolean };

export const PALETTE = ['#8b5cf6', '#22d3ee', '#f472b6', '#facc15', '#34d399', '#fb923c', '#60a5fa', '#e879f9'];
export const STATUS: Record<string, string> = {
  executed: 'En action',
  failed: 'Échec',
  refused: 'En attente d’accord',
  planned: 'Planifié',
  simulated: 'Simulé',
  rewound: 'Défait',
};

/** Nom affiché : sans l'identifiant de l'utilisateur (« stella@<id>-b2 » → « Stella · branche 2 »). */
export const agentLabel = (name: string) => {
  const plain = name.replace(/@[A-Za-z0-9_-]+?(?=-b[1-4]$|$)/, '');
  const branch = plain.match(/^(.*)-b([1-4])$/);
  const base = branch ? branch[1] : plain;
  const title = base.charAt(0).toUpperCase() + base.slice(1);
  return branch ? `${title} · branche ${branch[2]}` : title;
};

/** Couleur stable d'un agent : sa place dans la liste triée par nom. */
export function agentColor(name: string, agents: Agent[]) {
  const names = agents.map((a) => a.agent).sort();
  const i = Math.max(0, names.indexOf(name));
  return PALETTE[i % PALETTE.length];
}

/** Agents qui travaillent ensemble : les branches d'une même tâche (« stella-b1 », « stella-b2 ») et leur agent d'origine. */
export function collaborations(agents: Agent[]): Array<[string, string]> {
  const groups = new Map<string, string[]>();
  for (const a of agents) {
    const base = a.agent.replace(/-b[1-4]$/, '');
    if (base === a.agent) continue;
    groups.set(base, [...(groups.get(base) ?? []), a.agent]);
  }
  const links: Array<[string, string]> = [];
  for (const [base, members] of groups) {
    if (agents.some((a) => a.agent === base)) members.forEach((m) => links.push([base, m]));
    for (let i = 0; i < members.length; i++) for (let j = i + 1; j < members.length; j++) links.push([members[i], members[j]]);
  }
  return links;
}
