import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import { AgentIcon, NIVEAUX, conversationUrl } from './icons';
import type { Catalogue } from './icons';
import './agents.css';

const normalize = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();

/**
 * Agents métiers : un spécialiste senior par domaine. Stella choisit elle-même le bon agent quand
 * on lui confie une tâche ; cette page permet aussi d'ouvrir l'espace d'un agent ou de lui parler.
 */
export default function AgentsPage() {
  const [query, setQuery] = useState('');
  const [groupe, setGroupe] = useState('tous');
  const { data, isLoading, isError } = useQuery<Catalogue>({
    queryKey: ['stella', 'agents-metiers'],
    queryFn: () => request.get<Catalogue>('/api/stella/agents-metiers'),
    staleTime: 5 * 60_000,
  });

  const visible = useMemo(() => {
    const q = normalize(query.trim());
    return (data?.agents ?? []).filter(
      (a) =>
        (groupe === 'tous' || a.groupe === groupe) &&
        (!q || normalize(`${a.nom} ${a.description} ${a.secteur ?? ''} ${a.exemples.join(' ')}`).includes(q)),
    );
  }, [data, query, groupe]);

  return (
    <main className="sta-page" aria-labelledby="sta-title">
      <header className="sta-hero">
        <div>
          <p className="sta-kicker">STELLA · Agents métiers</p>
          <h1 id="sta-title">Un expert senior pour chaque métier</h1>
          <p>
            {data ? `${data.agents.length} spécialistes` : 'Des spécialistes'} prêts à travailler sur votre PC. Confiez une tâche à
            Stella : elle choisit le bon. Ou ouvrez directement l’espace d’un agent.
          </p>
        </div>
        <label className="sta-search">
          <span className="sr-only">Rechercher un agent</span>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Rechercher : TVA, douane, devis, paie, permis…"
          />
        </label>
      </header>

      {data && (
        <nav className="sta-filters" aria-label="Domaines">
          {[{ id: 'tous', nom: 'Tous' }, ...data.groupes].map((g) => (
            <button key={g.id} type="button" className={groupe === g.id ? 'is-on' : ''} aria-pressed={groupe === g.id} onClick={() => setGroupe(g.id)}>
              {g.nom}
            </button>
          ))}
        </nav>
      )}

      {isLoading && <p className="sta-state">Chargement des agents…</p>}
      {isError && <p className="sta-state is-bad">Le catalogue des agents est indisponible pour le moment.</p>}
      {data && !visible.length && <p className="sta-state">Aucun agent ne correspond à « {query} ».</p>}

      <ul className="sta-grid">
        {visible.map((agent) => (
          <li key={agent.slug} className="sta-card">
            <Link to={`/agents-metiers/${agent.slug}`} className="sta-card-main">
              <span className="sta-icon">
                <AgentIcon name={agent.icone} className="size-5" />
              </span>
              <span className="sta-card-text">
                <strong>{agent.nom}</strong>
                <span>{agent.description}</span>
              </span>
              <span className={`sta-level is-${agent.niveau}`}>{NIVEAUX[agent.niveau]}</span>
            </Link>
            <div className="sta-card-actions">
              <Link to={`/agents-metiers/${agent.slug}`}>Son espace</Link>
              <Link to={conversationUrl(agent.agentId)} className="is-main">
                Lui confier une tâche
              </Link>
            </div>
          </li>
        ))}
      </ul>
    </main>
  );
}
