import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import { LiveFrame } from './LiveFrame';

type Simulated = { intent: string; app?: string; op: string };
type Branch = {
  id: string;
  instruction: string;
  path: string;
  status: 'exploring' | 'done' | 'failed' | 'kept' | 'dropped';
  summary: string;
  score?: number | null;
  judge_note: string;
  judge: string;
  simulated: Simulated[];
};
type BranchSet = {
  id: string;
  folder: string;
  criteria: string;
  created_ms: number;
  status: 'exploring' | 'merged' | 'discarded';
  branches: Branch[];
  winner?: string | null;
  files: number;
  bytes: number;
  block_cloned: boolean;
  fork_ms: number;
  skipped_secrets: number;
};
type AgentWindow = { window: number };
type Agent = { agent: string; windows: AgentWindow[]; intent: string };

const STATUS: Record<Branch['status'], string> = {
  exploring: 'En exploration',
  done: 'Terminée',
  failed: 'Échec',
  kept: 'Gardée',
  dropped: 'Écartée',
};
const PALETTE = ['#8b5cf6', '#22d3ee', '#f472b6', '#facc15'];
const folderName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const size = (bytes: number) => (bytes >= 1 << 20 ? `${(bytes / (1 << 20)).toFixed(1)} Mo` : `${Math.max(1, Math.round(bytes / 1024))} Ko`);
const errorText = (error: unknown) =>
  (error as { response?: { data?: { message?: string } } })?.response?.data?.message ?? (error as Error)?.message ?? 'Erreur';

/** Bureaux parallèles : les branches côte à côte, la note du juge et « Garder celle-ci ». */
export default function Branches({ agents, emptyHint }: { agents: Agent[]; emptyHint?: string }) {
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState<{ set: BranchSet; branch: Branch } | null>(null);
  const { data } = useQuery<BranchSet[]>({
    queryKey: ['stella', 'branches'],
    queryFn: () => request.get<BranchSet[]>('/api/stella/constellation/branches'),
    refetchInterval: 2500,
    retry: false,
  });
  const refresh = () => {
    queryClient.invalidateQueries(['stella', 'branches']);
    queryClient.invalidateQueries(['stella', 'timeline']);
    queryClient.invalidateQueries(['stella', 'permissions']);
  };
  const merge = useMutation({
    mutationFn: ({ set, branch }: { set: string; branch: string }) =>
      request.post(`/api/stella/constellation/branches/${encodeURIComponent(set)}/merge`, { branch }) as Promise<{ permissions: number }>,
    onSuccess: () => {
      setConfirm(null);
      refresh();
    },
  });
  const discard = useMutation({
    mutationFn: (set: string) => request.post(`/api/stella/constellation/branches/${encodeURIComponent(set)}/discard`, {}),
    onSuccess: refresh,
  });

  // Ensembles en cours, et ceux tranchés depuis moins d'une heure (pour voir le résultat).
  const sets = (data ?? []).filter((s) => s.status === 'exploring' || Date.now() - s.created_ms < 3_600_000);
  if (!sets.length) return emptyHint ? <p className="cst-sky-hint">{emptyHint}</p> : null;

  const windowOf = (branch: Branch) => agents.find((a) => a.agent.endsWith(`-${branch.id}`) && a.windows.length)?.windows[0]?.window;
  const best = (set: BranchSet) =>
    set.branches.reduce<Branch | null>((top, b) => (b.score != null && (top?.score == null || b.score > (top.score ?? -1)) ? b : top), null)?.id;

  return (
    <section className="cst-branches" aria-label="Bureaux parallèles">
      <div className="cst-frise-head">
        <h2>Bureaux parallèles</h2>
        <p>Chaque branche essaie une approche sur sa copie du dossier. Envois et paiements y sont simulés. Gardez celle que vous préférez : l’original est remplacé d’un coup, et l’ancien état reste dans la frise.</p>
      </div>
      {sets.map((set) => {
        const top = best(set);
        return (
          <article key={set.id} className={`cst-set is-${set.status}`}>
            <header className="cst-set-head">
              <div>
                <strong>{folderName(set.folder)}</strong>
                <small>
                  {set.files} fichier{set.files > 1 ? 's' : ''} · {size(set.bytes)} · {set.block_cloned ? 'clonage instantané' : 'copie'} en {set.fork_ms} ms
                  {set.skipped_secrets > 0 && ` · ${set.skipped_secrets} élément(s) sensible(s) jamais copié(s)`}
                </small>
                {set.criteria && <p>Critères : {set.criteria}</p>}
              </div>
              {set.status === 'exploring' ? (
                <button type="button" className="cst-ghost" disabled={discard.isLoading} onClick={() => discard.mutate(set.id)}>
                  Abandonner tout
                </button>
              ) : (
                <em className="cst-set-done">{set.status === 'merged' ? `Branche ${set.winner} gardée` : 'Abandonné'}</em>
              )}
            </header>
            <div className="cst-lanes" style={{ ['--cst-cols' as string]: set.branches.length }}>
              {set.branches.map((b, i) => {
                const win = set.status === 'exploring' ? windowOf(b) : undefined;
                return (
                  <div key={b.id} className={`cst-lane is-${b.status}${top === b.id ? ' is-best' : ''}`} style={{ ['--cst-agent' as string]: PALETTE[i % PALETTE.length] }}>
                    <div className="cst-head">
                      <span className="cst-dot" aria-hidden="true" />
                      <strong>Branche {b.id.slice(1)}</strong>
                      <span className="cst-chip">{STATUS[b.status]}</span>
                    </div>
                    {win ? (
                      <LiveFrame window={win} wide={false} />
                    ) : (
                      <div className="cst-frame cst-frame-empty">{b.status === 'exploring' ? 'En attente d’une fenêtre…' : 'Travail sur fichiers'}</div>
                    )}
                    <div className="cst-lane-body">
                      <p className="cst-lane-task">{b.instruction}</p>
                      {b.summary && <p className="cst-lane-summary">{b.summary}</p>}
                      {b.score != null && (
                        <div className="cst-score" aria-label={`Note du juge : ${b.score} sur 10`}>
                          <span>
                            <i style={{ width: `${b.score * 10}%` }} />
                          </span>
                          <strong>{b.score.toFixed(1)}/10</strong>
                          {top === b.id && <em>Préférée du juge</em>}
                        </div>
                      )}
                      {b.judge_note && <p className="cst-lane-note">{b.judge_note}</p>}
                      {b.simulated.length > 0 && (
                        <ul className="cst-sim">
                          {b.simulated.map((a, k) => (
                            <li key={k}>Simulé : {a.intent || a.op}</li>
                          ))}
                        </ul>
                      )}
                      {set.status === 'exploring' && b.status !== 'failed' && (
                        <div className="cst-actions">
                          <button type="button" className="is-main" onClick={() => setConfirm({ set, branch: b })}>
                            Garder celle-ci
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </article>
        );
      })}
      {discard.isError && <div className="cst-note">{errorText(discard.error)}</div>}

      {confirm && (
        <div className="cst-confirm" role="alertdialog" aria-modal="true" aria-labelledby="cst-merge-title">
          <div>
            <h3 id="cst-merge-title">Garder la branche {confirm.branch.id.slice(1)} ?</h3>
            <p>
              « {folderName(confirm.set.folder)} » sera remplacé par cette version en une seule opération. Les autres branches seront supprimées. L’ancien état reste dans la
              frise : vous pourrez y revenir.
              {confirm.branch.simulated.length > 0 &&
                ` ${confirm.branch.simulated.length} envoi(s) simulé(s) vous seront ensuite proposés, un par un, avant d’être faits pour de vrai.`}
            </p>
            {merge.isError && <p className="cst-err">{errorText(merge.error)}</p>}
            <div className="cst-actions">
              <button
                type="button"
                className="is-main"
                autoFocus
                disabled={merge.isLoading}
                onClick={() => merge.mutate({ set: confirm.set.id, branch: confirm.branch.id })}
              >
                {merge.isLoading ? 'Fusion…' : 'Garder celle-ci'}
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
