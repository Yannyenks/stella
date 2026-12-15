import { useEffect, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import './brain.css';

type Brain = { endpoint: string; model: string };
type Down = Brain & { reason: string; until: number };
type BrainState = {
  current: (Brain & { fallbacks?: Brain[]; rapide?: Brain | null }) | null;
  defaut: Brain | null;
  active: Brain | null;
  down: Down[];
  options: { endpoint: string; models: string[] }[];
};

const PROVIDERS: Record<string, string> = {
  anthropic: 'Claude (Anthropic)',
  Ollama: 'Local · sur ce PC',
  NVIDIA: 'NVIDIA · Nemotron, Qwen…',
  'NVIDIA-reserve': 'NVIDIA · réserve',
  OpenRouter: 'OpenRouter',
  openAI: 'OpenAI',
  google: 'Google',
};
const LOCAL = new Set(['Ollama']);
const MAX_FALLBACKS = 3;

/** « claude-opus-5-5 » → « Claude Opus 5.5 », « nvidia/nemotron-3-nano-30b-a3b » → « Nemotron 3 Nano 30B A3B ». */
export function modelLabel(model: string) {
  const m = /^claude-([a-z]+)-(\d+)-(\d+)$/.exec(model);
  if (m) return `Claude ${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}`;
  return (model.split('/').pop() ?? model)
    .replace(/[-_]latest$/, '')
    .split(/[-_:]/)
    .filter(Boolean)
    .map((part) => (/^[a-z]?\d+(\.\d+)?[bm]$/i.test(part) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
}

const key = (b: Brain | null | undefined) => (b ? `${b.endpoint}\u0000${b.model}` : '');
const parse = (value: string): Brain | null => {
  if (!value) return null;
  const [endpoint, model] = value.split('\u0000');
  return { endpoint, model };
};
const same = (a?: Brain | null, b?: Brain | null) => !!a && !!b && a.endpoint === b.endpoint && a.model === b.model;

function ModelOptions({ options }: { options: BrainState['options'] }) {
  return (
    <>
      {options.map((group) => (
        <optgroup key={group.endpoint} label={PROVIDERS[group.endpoint] ?? group.endpoint}>
          {group.models.map((model) => (
            <option key={model} value={key({ endpoint: group.endpoint, model })}>
              {modelLabel(model)}
              {LOCAL.has(group.endpoint) ? ' · hors ligne' : ''}
            </option>
          ))}
        </optgroup>
      ))}
    </>
  );
}

/**
 * Cerveau de STELLA : le modèle choisi devient directement le cœur de son raisonnement, avec tous
 * ses outils. Des modèles de relève prennent le relais si le principal tombe (crédits épuisés,
 * clé refusée, service injoignable) ; il reprend sa place tout seul ensuite.
 */
export default function BrainSelector() {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const { data } = useQuery<BrainState>({
    queryKey: ['stella', 'brain'],
    queryFn: () => request.get<BrainState>('/api/stella/brain'),
    refetchInterval: open ? 5000 : 30_000,
    retry: false,
  });
  const save = useMutation({
    mutationFn: (body: (Brain & { fallbacks: Brain[]; rapide: Brain | null }) | null) =>
      request.put('/api/stella/brain', body ?? {}) as Promise<BrainState>,
    onSuccess: (state) => queryClient.setQueryData(['stella', 'brain'], state),
  });

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!data?.options?.length) return null;
  const chosen = data.current ?? data.defaut;
  const active = data.active ?? chosen;
  const relayed = !!active && !!chosen && !same(active, chosen);
  const local = active ? LOCAL.has(active.endpoint) : false;
  const fallbacks = data.current?.fallbacks ?? [];
  const rapide = data.current?.rapide ?? null;
  const downOf = (b?: Brain | null) => data.down?.find((d) => same(d, b));

  const commit = (primary: Brain | null, nextFallbacks: Brain[], nextRapide: Brain | null = rapide) => {
    const head = primary ?? data.defaut;
    const clean = nextFallbacks.filter((b, i) => !same(b, head) && nextFallbacks.findIndex((c) => same(c, b)) === i);
    const fast = same(nextRapide, head) ? null : nextRapide;
    if (!primary && !clean.length && !fast) return save.mutate(null);
    if (!head) return;
    save.mutate({ endpoint: head.endpoint, model: head.model, fallbacks: clean, rapide: fast });
  };
  const setFallback = (index: number, value: string) => {
    const next = [...fallbacks];
    const b = parse(value);
    if (b) next[index] = b;
    else next.splice(index, 1);
    commit(data.current ? { endpoint: data.current.endpoint, model: data.current.model } : null, next);
  };

  return (
    <div className="stb-wrap" ref={root}>
      <button
        type="button"
        className={`stb-brain${local ? ' is-local' : ''}${relayed ? ' is-relay' : ''}${save.isLoading ? ' is-saving' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}
        title="Modèle principal de Stella et modèles de relève"
      >
        <span className="stb-core" aria-hidden="true" />
        <span className="stb-label">{relayed ? 'Relève' : 'Cerveau'}</span>
        <span className="stb-value">{active ? modelLabel(active.model) : '—'}</span>
      </button>

      {open && (
        <div className="stb-panel" role="dialog" aria-label="Cerveau de Stella">
          <header>
            <strong>Cerveau de Stella</strong>
            <p>
              Le modèle principal raisonne avec tous les outils de Stella. S’il tombe, la relève prend le relais ; il
              reprend sa place tout seul dès qu’il répond de nouveau.
            </p>
          </header>

          {relayed && chosen && active && (
            <p className="stb-alert" role="status">
              {modelLabel(chosen.model)} est indisponible ({downOf(chosen)?.reason ?? 'en panne'}) :{' '}
              {modelLabel(active.model)} le remplace.
            </p>
          )}

          <label className="stb-row">
            <span>Principal</span>
            <select
              value={key(data.current)}
              disabled={save.isLoading}
              onChange={(e) => commit(parse(e.target.value), fallbacks)}
            >
              <option value="">{data.defaut ? `Par défaut · ${modelLabel(data.defaut.model)}` : 'Par défaut'}</option>
              <ModelOptions options={data.options} />
            </select>
            {downOf(chosen) && <em className="stb-down">{downOf(chosen)?.reason}</em>}
          </label>

          <label className="stb-row">
            <span>Rapide</span>
            <select
              value={key(rapide)}
              disabled={save.isLoading}
              onChange={(e) => commit(data.current ? { endpoint: data.current.endpoint, model: data.current.model } : null, fallbacks, parse(e.target.value))}
            >
              <option value="">Aucun : tout au principal</option>
              <ModelOptions options={data.options} />
            </select>
            <em className="stb-hint">Salutations, questions courtes, ordres directs (« ouvre Excel »)</em>
          </label>

          {[...fallbacks, null].slice(0, MAX_FALLBACKS).map((b, i) => (
            <label className="stb-row" key={i}>
              <span>Relève {i + 1}</span>
              <select value={key(b)} disabled={save.isLoading} onChange={(e) => setFallback(i, e.target.value)}>
                <option value="">{b ? 'Retirer' : 'Aucune'}</option>
                <ModelOptions options={data.options} />
              </select>
              {downOf(b) && <em className="stb-down">{downOf(b)?.reason}</em>}
            </label>
          ))}

          <footer>
            {data.defaut && <span>En dernier recours : {modelLabel(data.defaut.model)}</span>}
            {save.isError && (
              <span className="stb-error" role="alert">
                Non enregistré
              </span>
            )}
          </footer>
        </div>
      )}
    </div>
  );
}
