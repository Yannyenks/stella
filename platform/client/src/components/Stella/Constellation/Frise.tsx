import { useEffect, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';

export type Step = {
  id: string;
  at: number;
  agent: string;
  app?: string;
  op: string;
  intent: string;
  status: string;
  detail?: string;
  reversible: boolean;
  approvedBy?: string;
};

const STATUS: Record<string, string> = {
  executed: 'Fait',
  failed: 'Échec',
  refused: 'Refusé',
  rewound: 'Défait',
  planned: 'Prévu',
};
const time = (ms: number) => new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const label = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** Miniature chargée à la demande, avec l'authentification de la session (jamais d'URL directe). */
export function Thumb({ id }: { id: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let url: string | null = null;
    let stopped = false;
    request
      .getResponse<Blob>(`/api/stella/constellation/thumbnail/${encodeURIComponent(id)}`, { responseType: 'blob' })
      .then((res) => {
        if (stopped || res.status !== 200 || !res.data.size) return;
        url = URL.createObjectURL(res.data);
        setSrc(url);
      })
      .catch(() => undefined);
    return () => {
      stopped = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [id]);
  return src ? <img className="cst-thumb" src={src} alt="" /> : <span className="cst-thumb is-empty" aria-hidden="true" />;
}

/** Frise des actions des agents : chaque étape peut être défaite, ainsi que tout ce qui a suivi. */
export default function Frise({ agent, title = 'Frise' }: { agent?: string; title?: string }) {
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState<Step | null>(null);
  const { data } = useQuery<Step[]>({
    queryKey: ['stella', 'timeline', agent ?? ''],
    queryFn: () => request.get<Step[]>(`/api/stella/constellation/timeline?limit=80${agent ? `&agent=${encodeURIComponent(agent)}` : ''}`),
    refetchInterval: 3000,
    retry: false,
  });
  const rewind = useMutation({
    mutationFn: (step: Step) => request.post('/api/stella/constellation/rewind', { sinceMs: step.at, agent: agent ?? '' }) as Promise<{ rewound: number; failed?: number }>,
    onSuccess: () => {
      setConfirm(null);
      queryClient.invalidateQueries(['stella', 'timeline']);
    },
  });

  if (!data?.length) return null;
  const later = (step: Step) => data.filter((s) => s.at >= step.at && s.status === 'executed' && s.reversible).length;

  return (
    <section className="cst-frise" aria-label="Frise des actions">
      <div className="cst-frise-head">
        <h2>{title}</h2>
        <p>Tout ce que vos agents ont fait, du plus récent au plus ancien. Revenez à n’importe quel instant : Stella défait les actions dans l’ordre inverse.</p>
      </div>
      <ol>
        {data.map((step) => (
          <li key={step.id} className={`is-${step.status}`}>
            <Thumb id={step.id} />
            <div className="cst-frise-body">
              <div className="cst-frise-meta">
                <time dateTime={new Date(step.at).toISOString()}>{time(step.at)}</time>
                <strong>{label(step.agent || 'stella')}</strong>
                {step.app && <span>{step.app}</span>}
                <em>{STATUS[step.status] ?? step.status}</em>
                {step.approvedBy && <em className="is-ok">Avec votre accord</em>}
              </div>
              <p>{step.intent}</p>
            </div>
            {step.status === 'executed' && step.reversible && (
              <button type="button" onClick={() => setConfirm(step)}>
                Revenir à cet instant
              </button>
            )}
          </li>
        ))}
      </ol>

      {confirm && (
        <div className="cst-confirm" role="alertdialog" aria-modal="true" aria-labelledby="cst-confirm-title">
          <div>
            <h3 id="cst-confirm-title">Revenir avant « {confirm.intent} » ?</h3>
            <p>
              {later(confirm)} action{later(confirm) > 1 ? 's' : ''} sera défaite{later(confirm) > 1 ? 's' : ''}, de la plus récente à celle-ci. Les fichiers modifiés retrouvent leur
              sauvegarde. Les envois déjà partis (mails, paiements) ne peuvent pas être rappelés.
            </p>
            {rewind.isError && <p className="cst-err">{(rewind.error as Error)?.message}</p>}
            <div className="cst-actions">
              <button type="button" className="is-main" onClick={() => rewind.mutate(confirm)} disabled={rewind.isLoading} autoFocus>
                {rewind.isLoading ? 'Retour en cours…' : 'Revenir à cet instant'}
              </button>
              <button type="button" onClick={() => setConfirm(null)}>
                Annuler
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
