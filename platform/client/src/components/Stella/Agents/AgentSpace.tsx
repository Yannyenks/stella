import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import { AgentIcon, NIVEAUX, conversationUrl } from './icons';
import type { Catalogue } from './icons';
import './agents.css';

/**
 * Espace d'un agent métier : lui confier une tâche, lancer ses tâches fréquentes, ouvrir ses
 * logiciels et ses sites de travail, et le suivre pendant qu'il travaille (Constellation).
 */
export default function AgentSpace() {
  const { slug } = useParams();
  const navigate = useNavigate();
  const [task, setTask] = useState('');
  const { data } = useQuery<Catalogue>({
    queryKey: ['stella', 'agents-metiers'],
    queryFn: () => request.get<Catalogue>('/api/stella/agents-metiers'),
    staleTime: 5 * 60_000,
  });
  const open = useMutation({
    mutationFn: (ouvrir: string) => request.post(`/api/stella/agents-metiers/${slug}/ouvrir`, { ouvrir }) as Promise<{ ouvert: string }>,
  });

  const agent = data?.agents.find((a) => a.slug === slug);
  if (data && !agent) {
    return (
      <main className="sta-page">
        <p className="sta-state">Cet agent n’existe pas. <Link to="/agents-metiers">Voir tous les agents</Link></p>
      </main>
    );
  }
  if (!agent) return <main className="sta-page"><p className="sta-state">Chargement…</p></main>;

  const start = (prompt: string) => navigate(conversationUrl(agent.agentId, prompt, true));
  const groupe = data?.groupes.find((g) => g.id === agent.groupe)?.nom;

  return (
    <main className="sta-page" aria-labelledby="sta-agent-title">
      <Link to="/agents-metiers" className="sta-back">
        ← Tous les agents
      </Link>
      <header className="sta-agent-hero">
        <span className="sta-icon is-large">
          <AgentIcon name={agent.icone} className="size-8" />
        </span>
        <div>
          <p className="sta-kicker">
            {groupe}
            {agent.secteur ? ` · ${agent.secteur}` : ''}
          </p>
          <h1 id="sta-agent-title">{agent.nom}</h1>
          <p>{agent.description}</p>
        </div>
        <span className={`sta-level is-${agent.niveau}`}>{NIVEAUX[agent.niveau]}</span>
      </header>

      <section className="sta-panel" aria-labelledby="sta-task">
        <h2 id="sta-task">Lui confier une tâche</h2>
        <form
          className="sta-task"
          onSubmit={(e) => {
            e.preventDefault();
            if (task.trim()) start(task.trim());
          }}
        >
          <textarea value={task} onChange={(e) => setTask(e.target.value)} rows={3} placeholder={agent.exemples[0]} aria-label="Tâche à confier" />
          <button type="submit" disabled={!task.trim()}>
            Lancer
          </button>
        </form>
        <div className="sta-chips" aria-label="Tâches fréquentes">
          {agent.exemples.map((exemple) => (
            <button key={exemple} type="button" onClick={() => start(exemple)}>
              {exemple}
            </button>
          ))}
        </div>
      </section>

      <div className="sta-columns">
        <section className="sta-panel" aria-labelledby="sta-space">
          <h2 id="sta-space">Son espace de travail</h2>
          <ul className="sta-sections">
            {agent.espace.map((section) => (
              <li key={section}>
                <button type="button" onClick={() => start(`${section} : fais le point à partir de mes documents et propose les prochaines actions.`)}>
                  <strong>{section}</strong>
                  <span>Faire le point</span>
                </button>
              </li>
            ))}
          </ul>
        </section>

        <section className="sta-panel" aria-labelledby="sta-tools">
          <h2 id="sta-tools">Ses outils de travail</h2>
          {!agent.logiciels.length && !agent.sites.length && <p className="sta-muted">Cet agent travaille dans STELLA, avec vos documents.</p>}
          <ul className="sta-tools">
            {agent.logiciels.map((l) => (
              <li key={l.ouvrir}>
                <button type="button" onClick={() => open.mutate(l.ouvrir)} disabled={open.isLoading}>
                  Ouvrir {l.nom}
                </button>
              </li>
            ))}
            {agent.sites.map((s) => (
              <li key={s.url}>
                <a href={s.url} target="_blank" rel="noreferrer noopener">
                  {s.nom} ↗
                </a>
              </li>
            ))}
          </ul>
          {open.isSuccess && <p className="sta-muted" role="status">{open.data?.ouvert} s’ouvre sur votre écran.</p>}
          {open.isError && (
            <p className="sta-muted is-bad" role="alert">
              Ouverture impossible (réservée à l’administrateur du poste).
            </p>
          )}
          <p className="sta-muted">
            Quand il travaille, l’agent ouvre lui-même ses logiciels sur un écran invisible : suivez-le en direct dans{' '}
            <Link to="/constellation">Constellation</Link>.
          </p>
        </section>
      </div>
    </main>
  );
}
