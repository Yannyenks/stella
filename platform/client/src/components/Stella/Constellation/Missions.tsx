import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import './missions.css';

type Counts = Partial<Record<'planifiee' | 'en_cours' | 'reussie' | 'echouee' | 'bloquee' | 'annulee', number>>;
type Mission = {
  id: string;
  objective: string;
  criteria: string[];
  status: string;
  report?: string | null;
  budgetEur: number;
  spentEur: number;
  maxAgents: number;
  approvedAt?: string | null;
  createdAt: string;
  counts: Counts;
};
type Step = {
  id: string;
  position: number;
  title: string;
  status: string;
  kind: string;
  tier: string;
  dependsOn: number[];
  attempts: number;
  costEur: number;
  summary?: string | null;
  error?: string | null;
};
type MissionEvent = { kind: string; detail: string; created_at: string };
type Overview = { missions: Mission[]; orchestrator: { running: number; limit: number; maxAgents: number } };
type Detail = { mission: Mission; steps: Step[]; events: MissionEvent[] };

const STATUS: Record<string, string> = {
  planifiee: 'À valider',
  en_cours: 'En cours',
  en_pause: 'En pause',
  bloquee: 'Bloquée',
  reussie: 'Réussie',
  echouee: 'En échec',
  annulee: 'Annulée',
};
const STEP_STATUS: Record<string, string> = { planifiee: 'En attente', en_cours: 'En cours', reussie: 'Réussie', echouee: 'Échec', bloquee: 'Bloquée', annulee: 'Annulée' };
const total = (c: Counts) => Object.values(c).reduce((a, b) => a + (b ?? 0), 0);
const eur = (n: number) => `${n.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
const errorText = (error: unknown) =>
  (error as { response?: { data?: { message?: string } } })?.response?.data?.message ?? (error as Error)?.message ?? 'Erreur';

function Progress({ counts }: { counts: Counts }) {
  const n = Math.max(1, total(counts));
  const seg = (k: keyof Counts) => `${(((counts[k] ?? 0) / n) * 100).toFixed(2)}%`;
  return (
    <div className="msn-bar" role="img" aria-label={`${counts.reussie ?? 0} réussies sur ${total(counts)}`}>
      <i className="is-ok" style={{ width: seg('reussie') }} />
      <i className="is-run" style={{ width: seg('en_cours') }} />
      <i className="is-bad" style={{ width: seg('echouee') }} />
      <i className="is-wait" style={{ width: seg('bloquee') }} />
    </div>
  );
}

function NewMission({ defaultAgents }: { defaultAgents: number }) {
  const queryClient = useQueryClient();
  const [objective, setObjective] = useState('');
  const [criteria, setCriteria] = useState('');
  const [budget, setBudget] = useState('5');
  const [agents, setAgents] = useState(String(defaultAgents));
  const plan = useMutation({
    mutationFn: () =>
      request.post('/api/stella/missions', {
        objective,
        criteria: criteria.split('\n').map((c) => c.trim()).filter(Boolean),
        budgetEur: Number(budget.replace(',', '.')),
        maxAgents: Number(agents),
      }) as Promise<Mission>,
    onSuccess: () => {
      setObjective('');
      setCriteria('');
      queryClient.invalidateQueries(['stella', 'missions']);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (objective.trim().length >= 5) plan.mutate();
  };
  return (
    <form className="msn-new" onSubmit={submit}>
      <h2>Nouvelle mission</h2>
      <p>Décrivez le résultat attendu. Stella le découpe en tâches, propose un plan, et rien ne démarre avant votre validation.</p>
      <textarea value={objective} onChange={(e) => setObjective(e.target.value)} placeholder="Ex. : Analyser les 300 contrats du dossier Clients et produire une synthèse des risques par client" rows={3} aria-label="Objectif" />
      <textarea value={criteria} onChange={(e) => setCriteria(e.target.value)} placeholder="Critères de réussite (un par ligne, facultatif)" rows={2} aria-label="Critères de réussite" />
      <div className="msn-row">
        <label>
          Budget maximal
          <span className="msn-input">
            <input inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} aria-label="Budget en euros" />€
          </span>
        </label>
        <label>
          Agents simultanés
          <span className="msn-input">
            <input inputMode="numeric" value={agents} onChange={(e) => setAgents(e.target.value)} aria-label="Agents simultanés" />
          </span>
        </label>
        <button type="submit" disabled={objective.trim().length < 5 || plan.isLoading}>
          {plan.isLoading ? 'Stella prépare le plan…' : 'Préparer le plan'}
        </button>
      </div>
      {plan.isError && <p className="cst-err">{errorText(plan.error)}</p>}
    </form>
  );
}

function MissionDetail({ id }: { id: string }) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<string>('');
  const [budget, setBudget] = useState('');
  const { data } = useQuery<Detail>({
    queryKey: ['stella', 'missions', id, filter],
    queryFn: () => request.get<Detail>(`/api/stella/missions/${id}${filter ? `?status=${filter}` : ''}`),
    refetchInterval: 4000,
    keepPreviousData: true,
  });
  const act = useMutation({
    mutationFn: ({ path, body }: { path: string; body?: unknown }) => request.post(`/api/stella/missions/${id}/${path}`, body ?? {}),
    onSuccess: () => queryClient.invalidateQueries(['stella', 'missions']),
  });
  if (!data) return <div className="msn-detail is-loading">Chargement…</div>;
  const { mission, steps, events } = data;
  const n = total(mission.counts);
  const bureau = steps.filter((s) => s.kind === 'bureau').length;

  return (
    <section className="msn-detail" aria-label="Mission">
      <header>
        <div>
          <span className={`msn-status is-${mission.status}`}>{STATUS[mission.status] ?? mission.status}</span>
          <h3>{mission.objective}</h3>
          {mission.criteria.length > 0 && <p className="msn-criteria">Critères : {mission.criteria.join(' · ')}</p>}
        </div>
        <dl className="msn-figures">
          <div>
            <dt>Tâches</dt>
            <dd>
              {mission.counts.reussie ?? 0} / {n}
            </dd>
          </div>
          <div>
            <dt>Agents au travail</dt>
            <dd>{mission.counts.en_cours ?? 0}</dd>
          </div>
          <div>
            <dt>Dépense</dt>
            <dd>
              {eur(mission.spentEur)} <small>/ {eur(mission.budgetEur)}</small>
            </dd>
          </div>
        </dl>
      </header>
      <Progress counts={mission.counts} />

      {mission.status === 'planifiee' && (
        <div className="msn-approve" role="group" aria-label="Validation de la mission">
          <div>
            <strong>Valider la mission en une fois</strong>
            <p>
              {n} tâche{n > 1 ? 's' : ''}, jusqu’à {mission.maxAgents} agents en parallèle, {eur(mission.budgetEur)} au plus.
              {bureau > 0 && ` ${bureau} tâche(s) agiront dans vos logiciels, sur des écrans invisibles.`} Dans ce périmètre, Stella ne vous redemandera rien ; les envois,
              paiements et publications restent soumis à votre accord.
            </p>
          </div>
          <div className="cst-actions">
            <button type="button" className="is-main" disabled={act.isLoading} onClick={() => act.mutate({ path: 'approve' })}>
              Valider et lancer
            </button>
            <button type="button" disabled={act.isLoading} onClick={() => act.mutate({ path: 'cancel' })}>
              Abandonner
            </button>
          </div>
        </div>
      )}
      {mission.status === 'en_cours' && (
        <div className="cst-actions msn-controls">
          <button type="button" onClick={() => act.mutate({ path: 'pause' })}>
            Mettre en pause
          </button>
          <button type="button" onClick={() => act.mutate({ path: 'cancel' })}>
            Arrêter
          </button>
        </div>
      )}
      {(mission.status === 'en_pause' || mission.status === 'bloquee') && (
        <div className="msn-approve">
          <div>
            <strong>{mission.status === 'bloquee' && mission.spentEur >= mission.budgetEur ? 'Budget atteint' : 'Mission arrêtée'}</strong>
            <p>
              {mission.status === 'bloquee' && mission.spentEur >= mission.budgetEur
                ? 'Augmentez le budget pour continuer, ou arrêtez ici.'
                : (mission.counts.bloquee ?? 0) > 0
                  ? `${mission.counts.bloquee} tâche(s) attendent : elles dépendent d’une tâche en échec ou doivent être faites sur le bureau.`
                  : 'Reprenez quand vous voulez.'}
            </p>
          </div>
          <div className="cst-actions">
            {mission.spentEur >= mission.budgetEur && (
              <span className="msn-input">
                <input inputMode="decimal" placeholder={String(Math.ceil(mission.budgetEur * 2))} value={budget} onChange={(e) => setBudget(e.target.value)} aria-label="Nouveau budget" />€
              </span>
            )}
            <button type="button" className="is-main" onClick={() => act.mutate({ path: 'resume', body: { budgetEur: Number(budget.replace(',', '.')) || undefined } })}>
              Reprendre
            </button>
            <button type="button" onClick={() => act.mutate({ path: 'cancel' })}>
              Arrêter
            </button>
          </div>
        </div>
      )}
      {act.isError && <p className="cst-err">{errorText(act.error)}</p>}
      {mission.report && (
        <article className="msn-report">
          <h4>Bilan</h4>
          <p>{mission.report}</p>
        </article>
      )}

      <div className="msn-steps-head">
        <h4>Tâches</h4>
        <div className="cst-rail-ranges" role="group" aria-label="Filtrer les tâches">
          {['', 'en_cours', 'reussie', 'echouee', 'bloquee', 'planifiee'].map((f) => (
            <button key={f || 'tout'} type="button" className={filter === f ? 'is-on' : ''} onClick={() => setFilter(f)}>
              {f ? STEP_STATUS[f] : 'Toutes'}
            </button>
          ))}
        </div>
      </div>
      <ol className="msn-steps">
        {steps.map((s) => (
          <li key={s.id} className={`is-${s.status}`}>
            <span className="msn-pos">{s.position + 1}</span>
            <div>
              <strong>{s.title}</strong>
              <small>
                {STEP_STATUS[s.status] ?? s.status}
                {s.kind === 'bureau' ? ' · sur le bureau' : s.tier === 'standard' ? ' · approfondie' : ''}
                {s.dependsOn.length ? ` · après ${s.dependsOn.length} tâche(s)` : ''}
                {s.attempts > 1 ? ` · ${s.attempts} essais` : ''}
                {s.costEur ? ` · ${eur(s.costEur)}` : ''}
              </small>
              {(s.error || s.summary) && <p>{s.error ?? s.summary}</p>}
            </div>
          </li>
        ))}
        {steps.length === 0 && <li className="msn-none">Aucune tâche dans cette catégorie.</li>}
      </ol>

      <details className="msn-events">
        <summary>Journal de la mission</summary>
        <ul>
          {events.map((e, i) => (
            <li key={i}>
              <time>{new Date(e.created_at).toLocaleTimeString('fr-FR')}</time> {e.detail || e.kind}
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}

/** Missions orchestrées : préparer, valider une fois, suivre des centaines d'agents en direct. */
export default function Missions() {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const { data } = useQuery<Overview>({
    queryKey: ['stella', 'missions'],
    queryFn: () => request.get<Overview>('/api/stella/missions'),
    refetchInterval: 5000,
  });
  // Avancement poussé en direct : rafraîchissement groupé, au plus 2 fois par seconde.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onMission = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        queryClient.invalidateQueries(['stella', 'missions']);
      }, 500);
    };
    window.addEventListener('stella-mission', onMission);
    return () => {
      window.removeEventListener('stella-mission', onMission);
      if (timer) clearTimeout(timer);
    };
  }, [queryClient]);
  const list = data?.missions ?? [];
  const current = selected ?? list[0]?.id ?? null;

  return (
    <div className="msn">
      <aside className="msn-side">
        <div className="msn-engine" aria-label="Orchestrateur">
          <strong>{data?.orchestrator.running ?? 0}</strong> agents au travail
          <small>
            sur {data?.orchestrator.limit ?? '…'} possibles en ce moment (réglage : {data?.orchestrator.maxAgents ?? 200})
          </small>
        </div>
        <NewMission defaultAgents={data?.orchestrator.maxAgents ?? 200} />
        <ul className="msn-list" aria-label="Vos missions">
          {list.map((m) => (
            <li key={m.id}>
              <button type="button" className={m.id === current ? 'is-on' : ''} onClick={() => setSelected(m.id)}>
                <span className={`msn-status is-${m.status}`}>{STATUS[m.status] ?? m.status}</span>
                <strong>{m.objective}</strong>
                <Progress counts={m.counts} />
              </button>
            </li>
          ))}
        </ul>
      </aside>
      {current ? <MissionDetail id={current} /> : <div className="cst-empty msn-detail">Aucune mission pour l’instant : décrivez-en une à gauche.</div>}
    </div>
  );
}

