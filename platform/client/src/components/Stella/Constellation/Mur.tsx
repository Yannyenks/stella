import { LiveFrame } from './LiveFrame';
import type { Agent, MoveWindow } from './types';
import { agentColor, agentLabel, STATUS } from './types';

/** Mur d'écrans : une vignette en direct par fenêtre d'agent, avec sa tâche et ses commandes. */
export default function Mur({ agents, onFocus, move }: { agents: Agent[]; onFocus: (agent: string) => void; move: MoveWindow }) {
  const working = agents.filter((a) => a.windows.length > 0);
  if (!working.length) {
    return (
      <div className="cst-empty">
        <strong>Aucune fenêtre d’agent pour l’instant.</strong>
        Confiez une tâche à Stella : chaque agent apparaîtra ici avec sa fenêtre en direct.
      </div>
    );
  }
  return (
    <section className="cst-grid">
      {working.flatMap((a) =>
        a.windows.map((w) => {
          const invisible = w.screen !== 'real';
          return (
            <article key={`${a.agent}-${w.window}`} className="cst-tile" style={{ ['--cst-agent' as string]: agentColor(a.agent, agents) }}>
              <div className="cst-head">
                <span className="cst-dot" aria-hidden="true" />
                <strong>{agentLabel(a.agent)}</strong>
                <span className="cst-app">{w.title}</span>
                <span className={`cst-chip${a.status === 'failed' ? ' is-bad' : ''}`}>{STATUS[a.status] ?? a.status}</span>
              </div>
              <button type="button" className="cst-view" onClick={() => onFocus(a.agent)} aria-label={`Ouvrir ${agentLabel(a.agent)} en grand`}>
                <LiveFrame window={w.window} wide={false} />
              </button>
              <div className="cst-foot">
                <p className="cst-intent">{a.intent}</p>
                <span className="cst-screen">
                  {invisible ? 'Écran invisible' : 'Votre écran'} · {a.actions} action{a.actions > 1 ? 's' : ''}
                </span>
                <div className="cst-actions">
                  <button type="button" className="is-main" onClick={() => move({ window: w.window, screen: 'real', takeover: true })}>
                    Prendre la main
                  </button>
                  {!invisible && (
                    <button type="button" onClick={() => move({ window: w.window, screen: 'invisible' })}>
                      Envoyer hors écran
                    </button>
                  )}
                </div>
              </div>
            </article>
          );
        }),
      )}
    </section>
  );
}
