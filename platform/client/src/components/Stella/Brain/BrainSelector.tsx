import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import './brain.css';

type Brain = { endpoint: string; model: string };
type BrainState = { current: Brain | null; defaut: Brain | null; options: { endpoint: string; models: string[] }[] };

const PROVIDERS: Record<string, string> = { anthropic: 'Claude (Anthropic)', Ollama: 'Local · sur ce PC', openAI: 'OpenAI', google: 'Google' };
const LOCAL = new Set(['Ollama']);

/** « claude-opus-5-5 » → « Claude Opus 5.5 », « qwen2.5-stella:3b » → « Qwen2.5 Stella 3B ». */
export function modelLabel(model: string) {
  const m = /^claude-([a-z]+)-(\d+)-(\d+)$/.exec(model);
  if (m) return `Claude ${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}`;
  return model
    .replace(/[-_]latest$/, '')
    .split(/[-_:]/)
    .map((part) => (/^\d+(\.\d+)?[bm]$/i.test(part) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
}

const key = (b: Brain | null) => (b ? `${b.endpoint}\u0000${b.model}` : '');

/**
 * Cerveau de STELLA : le modèle choisi ici devient directement le cœur de son raisonnement, avec
 * toutes ses capacités (bureau, fichiers, missions…). Le choix vaut pour toutes vos conversations.
 */
export default function BrainSelector() {
  const queryClient = useQueryClient();
  const { data } = useQuery<BrainState>({
    queryKey: ['stella', 'brain'],
    queryFn: () => request.get<BrainState>('/api/stella/brain'),
    staleTime: 60_000,
    retry: false,
  });
  const save = useMutation({
    mutationFn: (brain: Brain | null) => request.put('/api/stella/brain', brain ?? {}) as Promise<BrainState>,
    onSuccess: (state) => queryClient.setQueryData(['stella', 'brain'], state),
  });

  if (!data?.options?.length) return null;
  const active = data.current ?? data.defaut;
  const local = active ? LOCAL.has(active.endpoint) : false;
  const onChange = (value: string) => {
    if (!value) return save.mutate(null);
    const [endpoint, model] = value.split('\u0000');
    save.mutate({ endpoint, model });
  };

  return (
    <label className={`stb-brain${local ? ' is-local' : ''}${save.isLoading ? ' is-saving' : ''}`} title="Modèle principal : le cœur du raisonnement de Stella, avec tous ses outils">
      <span className="stb-core" aria-hidden="true" />
      <span className="stb-label">Cerveau</span>
      <span className="stb-value">{active ? modelLabel(active.model) : '—'}</span>
      <select aria-label="Modèle principal de Stella" value={key(data.current)} disabled={save.isLoading} onChange={(e) => onChange(e.target.value)}>
        <option value="">{data.defaut ? `Par défaut · ${modelLabel(data.defaut.model)}` : 'Par défaut'}</option>
        {data.options.map((group) => (
          <optgroup key={group.endpoint} label={PROVIDERS[group.endpoint] ?? group.endpoint}>
            {group.models.map((model) => (
              <option key={model} value={key({ endpoint: group.endpoint, model })}>
                {modelLabel(model)}
                {LOCAL.has(group.endpoint) ? ' · hors ligne' : ''}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      {save.isError && <span className="stb-error" role="alert">Non enregistré</span>}
    </label>
  );
}
