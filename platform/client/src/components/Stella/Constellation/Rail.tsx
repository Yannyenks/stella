import { useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import { Thumb } from './Frise';
import type { Step } from './Frise';
import type { Agent } from './types';
import { agentColor, agentLabel } from './types';

const RANGES = [
  { label: '5 min', ms: 5 * 60_000 },
  { label: '15 min', ms: 15 * 60_000 },
  { label: '1 h', ms: 60 * 60_000 },
];
const time = (ms: number) => new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Rail de timeline, en bas : une piste par agent ; on choisit un instant pour le revoir et y revenir. */
export default function Rail({ agents }: { agents: Agent[] }) {
  const queryClient = useQueryClient();
  const [range, setRange] = useState(RANGES[1].ms);
  const [picked, setPicked] = useState<Step | null>(null);
  const [confirm, setConfirm] = useState(false);
  const { data } = useQuery<Step[]>({
    queryKey: ['stella', 'timeline', 'rail'],
    queryFn: () => request.get<Step[]>('/api/stella/constellation/timeline?limit=300'),
    refetchInterval: 5000,
    retry: false,
  });
  const rewind = useMutation({
    mutationFn: (step: Step) => request.post('/api/stella/constellation/rewind', { sinceMs: step.at, agent: step.agent }),
    onSuccess: () => {
      setConfirm(false);
      setPicked(null);
      queryClient.invalidateQueries(['stella', 'timeline']);
    },
  });

  const now = Date.now();
  const start = now - range;
  const tracks = useMemo(() => {
    const byAgent = new Map<string, Step[]>();
    for (const s of data ?? []) {
      if (s.at < start) continue;
      const name = s.agent || 'stella';
      byAgent.set(name, [...(byAgent.get(name) ?? []), s]);
    }
    return [...byAgent.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [data, start]);

  const pos = (at: number) => `${Math.max(0, Math.min(100, ((at - start) / range) * 100))}%`;
  // Clavier : flèches gauche/droite pour passer d'une étape à l'autre.
  const steps = useMemo(() => tracks.flatMap(([, s]) => s).sort((a, b) => a.at - b.at), [tracks]);
  const onKey = (e: KeyboardEvent) => {
    if (!steps.length || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const i = picked ? steps.findIndex((s) => s.id === picked.id) : steps.length;
    const next = steps[Math.max(0, Math.min(steps.length - 1, i + (e.key === 'ArrowRight' ? 1 : -1)))];
    setPicked(next);
  };

  return (
    <section className="cst-rail" aria-label="Rail de timeline" tabIndex={0} onKeyDown={onKey}>
      <div className="cst-rail-top">
        <strong>Timeline</strong>
        <div className="cst-rail-ranges" role="group" aria-label="Durée affichée">
          {RANGES.map((r) => (
            <button key={r.ms} type="button" className={range === r.ms ? 'is-on' : ''} onClick={() => setRange(r.ms)}>
              {r.label}
            </button>
          ))}
        </div>
      </div>
      <div className="cst-rail-tracks">
        {tracks.length === 0 && <p className="cst-rail-empty">Aucune action sur cette période.</p>}
        {tracks.map(([agent, items]) => (
          <div key={agent} className="cst-track" style={{ ['--cst-agent' as string]: agentColor(agent, agents) }}>
            <span className="cst-track-name">{agentLabel(agent)}</span>
            <div className="cst-track-line">
              {items.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className={`cst-mark is-${s.status}${picked?.id === s.id ? ' is-on' : ''}`}
                  style={{ left: pos(s.at) }}
                  onClick={() => setPicked(picked?.id === s.id ? null : s)}
                  aria-label={`${time(s.at)} — ${s.intent}`}
                  title={`${time(s.at)} — ${s.intent}`}
                />
              ))}
            </div>
          </div>
        ))}
      </div>

      {picked && (
        <div className="cst-rail-pop" role="dialog" aria-label="Instant choisi">
          <Thumb id={picked.id} />
          <div>
            <small>
              {time(picked.at)} · {agentLabel(picked.agent || 'stella')}
              {picked.app ? ` · ${picked.app}` : ''}
            </small>
            <p>{picked.intent}</p>
            {confirm ? (
              <div className="cst-actions">
                <button type="button" className="is-main" disabled={rewind.isLoading} onClick={() => rewind.mutate(picked)} autoFocus>
                  {rewind.isLoading ? 'Retour…' : `Défaire ceci et la suite de ${agentLabel(picked.agent || 'stella')}`}
                </button>
                <button type="button" onClick={() => setConfirm(false)}>
                  Annuler
                </button>
              </div>
            ) : (
              picked.status === 'executed' &&
              picked.reversible && (
                <div className="cst-actions">
                  <button type="button" className="is-main" onClick={() => setConfirm(true)}>
                    Revenir à cet instant
                  </button>
                </div>
              )
            )}
            {rewind.isError && <p className="cst-err">{(rewind.error as Error)?.message}</p>}
          </div>
        </div>
      )}
    </section>
  );
}
