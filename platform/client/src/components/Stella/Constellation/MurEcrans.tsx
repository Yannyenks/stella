import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { useDocumentTitle } from '~/hooks';
import Branches from './Branches';
import Missions from './Missions';
import Focus from './Focus';
import Mur from './Mur';
import Orbe from './Orbe';
import Rail from './Rail';
import { useLiveChannel, useLiveEvents } from './live';
import type { LiveEvent } from './live';
import type { Overview, Permission } from './types';
import { agentColor, agentLabel, collaborations } from './types';
import type { Star } from './Ciel';
import './constellation.css';
import './dashboard.css';

// La scène 3D (Three.js) n'est chargée que pour la vue Constellation.
const Ciel = lazy(() => import('./Ciel'));

type View = 'ciel' | 'missions' | 'mur' | 'focus' | 'branches';
const VIEWS: Array<{ id: View; label: string }> = [
  { id: 'ciel', label: 'Constellation' },
  { id: 'missions', label: 'Missions' },
  { id: 'mur', label: 'Mur d’écrans' },
  { id: 'focus', label: 'Focus' },
  { id: 'branches', label: 'Branches' },
];
const RECENT_MS = 20_000;

function webglAvailable() {
  try {
    const canvas = document.createElement('canvas');
    return Boolean(canvas.getContext('webgl2') || canvas.getContext('webgl'));
  } catch {
    return false;
  }
}

/** Tableau de bord Constellation : 4 vues, rail de timeline, orbe vocal, données poussées en direct. */
export default function Dashboard() {
  useDocumentTitle('Constellation | STELLA');
  const isSmallScreen = useDrawerViewport();
  const queryClient = useQueryClient();
  const calm = Boolean(useReducedMotion());
  const connected = useLiveChannel();
  const [view, setView] = useState<View>('ciel');
  const [focused, setFocused] = useState<string | null>(null);
  const [fps, setFps] = useState<number | null>(null);
  const webgl = useMemo(webglAvailable, []);

  // Données poussées : chaque événement du core rafraîchit ce qu'il concerne (au plus 4 fois par seconde).
  const pending = useRef(new Set<string>());
  const flush = useRef<ReturnType<typeof setTimeout> | null>(null);
  useLiveEvents(
    useCallback(
      (e: LiveEvent) => {
        const keys = {
          action: ['constellation', 'timeline'],
          permission: ['permissions', 'constellation'],
          permission_answer: ['permissions', 'timeline'],
          branches: ['branches', 'timeline'],
          window_moved: ['constellation'],
          emergency_stop: ['constellation'],
          resume: ['constellation'],
          policy: ['policies'],
        }[e.kind] ?? [];
        keys.forEach((k) => pending.current.add(k));
        if (!flush.current) {
          flush.current = setTimeout(() => {
            flush.current = null;
            pending.current.forEach((k) => queryClient.invalidateQueries(['stella', k]));
            pending.current.clear();
          }, 250);
        }
      },
      [queryClient],
    ),
  );
  useEffect(() => () => clearTimeout(flush.current ?? undefined), []);

  const { data, isError } = useQuery<Overview>({
    queryKey: ['stella', 'constellation'],
    queryFn: () => request.get<Overview>('/api/stella/constellation/agents'),
    // Avec le canal en direct, l'interrogation n'est plus qu'un filet de sécurité.
    refetchInterval: connected ? 15_000 : 2000,
    retry: false,
  });
  const { data: permissions } = useQuery<Permission[]>({
    queryKey: ['stella', 'permissions'],
    queryFn: () => request.get<Permission[]>('/api/stella/constellation/permissions'),
    refetchInterval: connected ? 15_000 : 2000,
    retry: false,
  });
  const move = useMutation({
    mutationFn: ({ window, screen, takeover }: { window: number; screen: string; takeover?: boolean }) =>
      request.post(`/api/stella/constellation/window/${window}`, { screen, takeover }),
    onSuccess: () => queryClient.invalidateQueries(['stella', 'constellation']),
  });

  const agents = useMemo(() => [...(data?.agents ?? [])].sort((a, b) => a.agent.localeCompare(b.agent)), [data]);
  const stars = useMemo<Star[]>(() => {
    const waiting = new Set((permissions ?? []).map((p) => p.agent));
    return agents.map((a) => ({
      id: a.agent,
      label: agentLabel(a.agent),
      color: agentColor(a.agent, agents),
      intent: a.intent,
      state: waiting.has(a.agent)
        ? 'waiting'
        : a.status === 'failed'
          ? 'failed'
          : Date.now() - a.at_ms < RECENT_MS
            ? 'active'
            : a.windows.length
              ? 'idle'
              : 'done',
    }));
  }, [agents, permissions]);
  const links = useMemo(() => collaborations(agents), [agents]);

  // Toucher une étoile : zoom, puis ouverture du Focus.
  const pick = useCallback((id: string) => {
    if (!id) return setFocused(null);
    setFocused(id);
    setTimeout(() => setView('focus'), calm ? 0 : 650);
  }, [calm]);

  const moveWindow = (args: { window: number; screen: string; takeover?: boolean }) => move.mutate(args);

  return (
    <div className="cst cst-dash">
      <header className="cst-top">
        {isSmallScreen && <OpenSidebar />}
        <div>
          <h1>Constellation</h1>
          <p>
            Vos agents au travail, en direct
            {connected ? <span className="cst-live"> · en direct</span> : <span className="cst-live is-off"> · reconnexion…</span>}
            {fps != null && view === 'ciel' && <span className="cst-fps"> · {Math.round(fps)} im/s</span>}
          </p>
        </div>
        <nav className="cst-tabs" role="tablist" aria-label="Vues du tableau de bord">
          {VIEWS.map((v) => (
            <button key={v.id} type="button" role="tab" aria-selected={view === v.id} className={view === v.id ? 'is-on' : ''} onClick={() => setView(v.id)}>
              {v.label}
              {view === v.id && !calm && <motion.span layoutId="cst-tab" className="cst-tab-ink" transition={{ type: 'spring', stiffness: 500, damping: 40 }} />}
            </button>
          ))}
        </nav>
      </header>

      {isError && <div className="cst-note">Le tableau de bord est momentanément indisponible. Réessayez dans un instant.</div>}
      {data && !data.available && <div className="cst-note">L’arbitre stella-core n’est pas lancé : ouvrez l’application de bureau STELLA.</div>}

      <AnimatePresence mode="wait" initial={false}>
        <motion.main
          key={view}
          className="cst-view-area"
          initial={calm ? false : { opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={calm ? undefined : { opacity: 0, y: -8 }}
          transition={{ duration: 0.18 }}
        >
          {view === 'ciel' &&
            (webgl ? (
              <Suspense fallback={<div className="cst-sky cst-sky-loading">Chargement du ciel…</div>}>
                <Ciel stars={stars} links={links} selected={focused} onSelect={pick} calm={calm} onFps={setFps} />
                {stars.length === 0 && <p className="cst-sky-hint">Aucun agent pour l’instant : confiez une tâche à Stella, chaque agent deviendra une étoile.</p>}
              </Suspense>
            ) : (
              <ul className="cst-sky-flat" aria-label="Agents">
                {stars.map((s) => (
                  <li key={s.id} className={`is-${s.state}`} style={{ ['--cst-agent' as string]: s.color }}>
                    <button type="button" onClick={() => pick(s.id)}>
                      <span className="cst-dot" aria-hidden="true" />
                      <strong>{s.label}</strong>
                      <span>{s.intent}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ))}
          {view === 'missions' && <Missions />}
          {view === 'mur' && <Mur agents={agents} screens={data?.screens ?? []} onFocus={pick} move={moveWindow} />}
          {view === 'focus' && <Focus agents={agents} agent={focused} onPick={setFocused} move={moveWindow} />}
          {view === 'branches' && (
            <Branches agents={agents} emptyHint="Les bureaux parallèles apparaissent ici quand Stella essaie plusieurs approches d’une même tâche." />
          )}
        </motion.main>
      </AnimatePresence>
      {move.isError && <div className="cst-note">Déplacement impossible : {(move.error as Error)?.message}</div>}

      {data?.available && (
        <footer className="cst-dock">
          <Rail agents={agents} />
          <Orbe />
        </footer>
      )}
    </div>
  );
}
