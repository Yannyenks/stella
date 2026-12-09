import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import './constellation.css';

type Permission = {
  id: string;
  agent: string;
  createdMs: number;
  reason: string;
  intent?: string;
  app?: string;
  op?: string;
  external: boolean;
};

const label = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** Cartes d'accord en haut à droite, sur toutes les pages : l'agent attend la réponse. */
export default function PermissionCards() {
  const queryClient = useQueryClient();
  const { data } = useQuery<Permission[]>({
    queryKey: ['stella', 'permissions'],
    queryFn: () => request.get<Permission[]>('/api/stella/constellation/permissions'),
    // Poste sans arbitre ou utilisateur non administrateur : on cesse d'interroger.
    refetchInterval: (_data, query) => (query.state.status === 'error' ? false : 1500),
    retry: false,
    refetchOnWindowFocus: true,
  });
  const answer = useMutation({
    mutationFn: ({ id, approve }: { id: string; approve: boolean }) => request.post(`/api/stella/constellation/permissions/${encodeURIComponent(id)}`, { approve }),
    onSettled: () => {
      queryClient.invalidateQueries(['stella', 'permissions']);
      queryClient.invalidateQueries(['stella', 'timeline']);
    },
  });

  if (!data?.length) return null;
  return (
    <div className="cst-cards" role="region" aria-label="Demandes d’accord" aria-live="polite">
      {data.slice(0, 3).map((p) => {
        const busy = answer.isLoading && answer.variables?.id === p.id;
        return (
          <article key={p.id} className={`cst-card${p.external ? ' is-external' : ''}`}>
            <header>
              <span className="cst-dot" aria-hidden="true" />
              <strong>{label(p.agent)}</strong> demande votre accord
            </header>
            <p className="cst-card-intent">{p.intent || p.op}</p>
            <p className="cst-card-why">
              {p.app && <span>{p.app} · </span>}
              {p.reason}
            </p>
            <div className="cst-actions">
              <button type="button" className="is-main" disabled={busy} onClick={() => answer.mutate({ id: p.id, approve: true })}>
                Autoriser
              </button>
              <button type="button" disabled={busy} onClick={() => answer.mutate({ id: p.id, approve: false })}>
                Refuser
              </button>
            </div>
          </article>
        );
      })}
      {data.length > 3 && <p className="cst-card-more">+ {data.length - 3} autre{data.length - 3 > 1 ? 's' : ''} en attente</p>}
    </div>
  );
}
