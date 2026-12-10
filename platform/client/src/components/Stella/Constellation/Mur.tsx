import { LiveFrame } from './LiveFrame';
import type { Agent, AgentWindow, MoveWindow } from './types';
import { agentColor, agentLabel, STATUS } from './types';

type Screen = { id: string; kind: string; width?: number; height?: number };
type Placed = { agent: Agent; window: AgentWindow };

/**
 * Mur d'écrans, comme un bureau étendu : chaque écran (le vôtre et les écrans invisibles de
 * Stella) est un moniteur, avec les fenêtres des agents qui y travaillent, toutes en direct et en
 * même temps. Les agents travaillent sur plusieurs écrans à la fois ; vous les voyez tous.
 */
export default function Mur({ agents, screens, onFocus, move }: { agents: Agent[]; screens: Screen[]; onFocus: (agent: string) => void; move: MoveWindow }) {
  const placed: Placed[] = agents.flatMap((agent) => agent.windows.map((window) => ({ agent, window })));
  const known = new Set(screens.map((s) => s.id));
  // Un écran mentionné par une fenêtre mais absent de la liste reste affiché.
  const all: Screen[] = [...screens, ...[...new Set(placed.map((p) => p.window.screen))].filter((id) => !known.has(id)).map((id) => ({ id, kind: id === 'real' ? 'real' : 'virtual' }))];
  const ordered = [...all.filter((s) => s.kind === 'real'), ...all.filter((s) => s.kind !== 'real')];
  let virtualIndex = 0;

  if (!placed.length) {
    return (
      <div className="cst-empty">
        <strong>Aucune fenêtre d’agent pour l’instant.</strong>
        Confiez une tâche à Stella : ses agents ouvrent leurs logiciels sur des écrans invisibles, qui apparaîtront ici côte à côte, comme un bureau étendu.
      </div>
    );
  }

  return (
    <section className="cst-desk" aria-label="Écrans de Stella">
      {ordered.map((screen) => {
        const real = screen.kind === 'real';
        const name = real ? 'Votre écran' : `Écran invisible ${++virtualIndex}`;
        const here = placed.filter((p) => (p.window.screen || 'real') === screen.id);
        const busy = new Set(here.map((p) => p.agent.agent));
        return (
          <article key={screen.id} className={`cst-monitor${real ? ' is-real' : ''}`} aria-label={name}>
            <header>
              <strong>{name}</strong>
              <span>
                {screen.width && screen.height ? `${screen.width} × ${screen.height} · ` : ''}
                {here.length} fenêtre{here.length > 1 ? 's' : ''}
                {busy.size ? ` · ${busy.size} agent${busy.size > 1 ? 's' : ''}` : ''}
              </span>
            </header>
            <div className={`cst-monitor-screen n-${Math.min(here.length, 4)}`}>
              {here.length === 0 && <p className="cst-monitor-idle">{real ? 'Aucune fenêtre d’agent sur votre écran' : 'Écran libre'}</p>}
              {here.map(({ agent, window }) => (
                <div key={`${agent.agent}-${window.window}`} className="cst-pane" style={{ ['--cst-agent' as string]: agentColor(agent.agent, agents) }}>
                  <button type="button" className="cst-view" onClick={() => onFocus(agent.agent)} aria-label={`Ouvrir ${agentLabel(agent.agent)} en grand`}>
                    <LiveFrame window={window.window} wide={false} />
                  </button>
                  <div className="cst-pane-bar">
                    <span className="cst-dot" aria-hidden="true" />
                    <strong>{agentLabel(agent.agent)}</strong>
                    <span className="cst-app">{window.title}</span>
                    <span className={`cst-chip${agent.status === 'failed' ? ' is-bad' : ''}`}>{STATUS[agent.status] ?? agent.status}</span>
                  </div>
                  <div className="cst-pane-actions">
                    <button type="button" className="is-main" onClick={() => move({ window: window.window, screen: 'real', takeover: true })}>
                      Prendre la main
                    </button>
                    {!real && (
                      <button type="button" onClick={() => move({ window: window.window, screen: 'real' })}>
                        Sur mon écran
                      </button>
                    )}
                    {real && (
                      <button type="button" onClick={() => move({ window: window.window, screen: 'invisible' })}>
                        Hors écran
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
            {here[0]?.agent.intent && <p className="cst-monitor-intent">{here[0].agent.intent}</p>}
          </article>
        );
      })}
    </section>
  );
}
