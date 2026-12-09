import { useEffect, useState } from 'react';
import { LiveFrame } from './LiveFrame';
import Frise from './Frise';
import type { Agent, MoveWindow } from './types';
import { agentColor, agentLabel, STATUS } from './types';

/** Focus : un agent en grand (jusqu'à 30 images/s), sa bulle d'intention et son journal en direct. */
export default function Focus({ agents, agent, onPick, move }: { agents: Agent[]; agent: string | null; onPick: (agent: string) => void; move: MoveWindow }) {
  const current = agents.find((a) => a.agent === agent) ?? agents.find((a) => a.windows.length) ?? agents[0];
  const [window, setWindow] = useState<number | null>(null);
  // Nouvel agent suivi : sa première fenêtre (la liste se rafraîchit sans changer le choix).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setWindow(current?.windows[0]?.window ?? null), [current?.agent]);

  if (!current) {
    return (
      <div className="cst-empty">
        <strong>Aucun agent à suivre.</strong>
        Choisissez une étoile dans la vue Constellation, ou confiez une tâche à Stella.
      </div>
    );
  }
  const shown = current.windows.find((w) => w.window === window) ?? current.windows[0];
  return (
    <section className="cst-focus" style={{ ['--cst-agent' as string]: agentColor(current.agent, agents) }}>
      <div className="cst-focus-pick" role="tablist" aria-label="Agent suivi">
        {agents.map((a) => (
          <button
            key={a.agent}
            type="button"
            role="tab"
            aria-selected={a.agent === current.agent}
            className={a.agent === current.agent ? 'is-on' : ''}
            style={{ ['--cst-agent' as string]: agentColor(a.agent, agents) }}
            onClick={() => onPick(a.agent)}
          >
            <span className="cst-dot" aria-hidden="true" />
            {agentLabel(a.agent)}
          </button>
        ))}
      </div>
      <div className="cst-focus-main">
        <div className="cst-focus-screen">
          {shown ? <LiveFrame window={shown.window} wide fps={30} /> : <div className="cst-frame cst-frame-empty">Cet agent travaille sans fenêtre (fichiers, terminal).</div>}
          <div className="cst-bubble" aria-live="polite">
            <strong>{agentLabel(current.agent)}</strong>
            <span>{current.intent || 'En attente d’une tâche'}</span>
            <em>{STATUS[current.status] ?? current.status}</em>
          </div>
        </div>
        <div className="cst-focus-bar">
          {current.windows.length > 1 && (
            <select value={shown?.window} onChange={(e) => setWindow(Number(e.target.value))} aria-label="Fenêtre affichée">
              {current.windows.map((w) => (
                <option key={w.window} value={w.window}>
                  {w.title}
                </option>
              ))}
            </select>
          )}
          {shown && (
            <div className="cst-actions">
              <button type="button" className="is-main" onClick={() => move({ window: shown.window, screen: 'real', takeover: true })}>
                Prendre la main
              </button>
              {shown.screen === 'real' && (
                <button type="button" onClick={() => move({ window: shown.window, screen: 'invisible' })}>
                  Envoyer hors écran
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      <Frise agent={current.agent} title={`Journal de ${agentLabel(current.agent)}`} />
    </section>
  );
}
