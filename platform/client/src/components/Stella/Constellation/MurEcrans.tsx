import { useEffect, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { useDocumentTitle } from '~/hooks';
import Frise from './Frise';
import './constellation.css';

type AgentWindow = { window: number; title: string; app: string; screen: string };
type Agent = { agent: string; windows: AgentWindow[]; intent: string; status: string; at_ms: number; actions: number };
type Overview = { available: boolean; agents: Agent[]; screens: { id: string; kind: string }[] };

const PALETTE = ['#8b5cf6', '#22d3ee', '#f472b6', '#facc15', '#34d399', '#fb923c'];
const STATUS: Record<string, string> = { executed: 'En action', failed: 'Échec', refused: 'En attente d’accord', planned: 'Planifié' };
const label = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** Vignette en direct d'une fenêtre : 5 images/s, ou plus en vue agrandie ; rien n'est
 *  retransmis si l'image n'a pas changé (le serveur répond 204). */
function LiveFrame({ window, wide }: { window: number; wide: boolean }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const urlRef = useRef<string | null>(null);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (document.hidden) {
        timer = setTimeout(tick, 1000);
        return;
      }
      try {
        const res = await request.getResponse<Blob>(`/api/stella/constellation/frame/${window}?w=${wide ? 1280 : 480}`, {
          responseType: 'blob',
        });
        if (!stopped && res.status === 200 && res.data.size > 0) {
          const next = URL.createObjectURL(res.data);
          if (urlRef.current) URL.revokeObjectURL(urlRef.current);
          urlRef.current = next;
          setSrc(next);
          setFailed(false);
        }
      } catch {
        if (!stopped) setFailed(true);
      }
      if (!stopped) timer = setTimeout(tick, wide ? 100 : 200);
    };
    tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [window, wide]);

  useEffect(() => () => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
  }, []);

  if (failed && !src) return <div className="cst-frame cst-frame-empty">Fenêtre fermée ou impossible à capturer</div>;
  return src ? <img className="cst-frame" src={src} alt="Vue en direct de la fenêtre de l’agent" /> : <div className="cst-frame cst-frame-empty">Connexion…</div>;
}

export default function MurEcrans() {
  useDocumentTitle('Constellation | STELLA');
  const isSmallScreen = useDrawerViewport();
  const queryClient = useQueryClient();
  const [focus, setFocus] = useState<number | null>(null);
  const { data, isError } = useQuery<Overview>({
    queryKey: ['stella', 'constellation'],
    queryFn: () => request.get<Overview>('/api/stella/constellation/agents'),
    refetchInterval: 2000,
    retry: false,
  });
  const move = useMutation({
    mutationFn: ({ window, screen, takeover }: { window: number; screen: string; takeover?: boolean }) =>
      request.post(`/api/stella/constellation/window/${window}`, { screen, takeover }),
    onSuccess: () => queryClient.invalidateQueries(['stella', 'constellation']),
  });

  const agents = (data?.agents ?? []).filter((a) => a.windows.length > 0);

  return (
    <div className="cst">
      <header className="cst-top">
        {isSmallScreen && <OpenSidebar />}
        <div>
          <h1>Constellation</h1>
          <p>Vos agents au travail, en direct. Leurs fenêtres peuvent tourner hors de votre écran ; ramenez-les d’un clic.</p>
        </div>
      </header>

      {isError && <div className="cst-note">Le mur d’écrans est réservé à l’administrateur de ce poste.</div>}
      {data && !data.available && <div className="cst-note">L’arbitre stella-core n’est pas lancé : ouvrez l’application de bureau STELLA.</div>}
      {data?.available && agents.length === 0 && (
        <div className="cst-empty">
          <strong>Aucun agent au travail pour l’instant.</strong>
          Confiez une tâche à Stella : chaque agent apparaîtra ici avec sa fenêtre en direct.
        </div>
      )}

      <section className="cst-grid">
        {agents.flatMap((a, i) =>
          a.windows.map((w) => {
            const color = PALETTE[i % PALETTE.length];
            const wide = focus === w.window;
            const invisible = w.screen !== 'real';
            return (
              <article key={`${a.agent}-${w.window}`} className={`cst-tile${wide ? ' is-wide' : ''}`} style={{ ['--cst-agent' as string]: color }}>
                <div className="cst-head">
                  <span className="cst-dot" aria-hidden="true" />
                  <strong>{label(a.agent)}</strong>
                  <span className="cst-app">{w.title}</span>
                  <span className={`cst-chip${a.status === 'failed' ? ' is-bad' : ''}`}>{STATUS[a.status] ?? a.status}</span>
                </div>
                <button type="button" className="cst-view" onClick={() => setFocus(wide ? null : w.window)} aria-label={wide ? 'Réduire' : 'Agrandir'}>
                  <LiveFrame window={w.window} wide={wide} />
                </button>
                <div className="cst-foot">
                  <p className="cst-intent">{a.intent}</p>
                  <span className="cst-screen">{invisible ? 'Écran invisible' : 'Votre écran'}</span>
                  <div className="cst-actions">
                    <button type="button" className="is-main" onClick={() => move.mutate({ window: w.window, screen: 'real', takeover: true })}>
                      Prendre la main
                    </button>
                    {!invisible && (
                      <button type="button" onClick={() => move.mutate({ window: w.window, screen: 'invisible' })}>
                        Envoyer hors écran
                      </button>
                    )}
                  </div>
                </div>
              </article>
            );
          }),
        )}
      </section>
      {move.isError && <div className="cst-note">Déplacement impossible : {(move.error as Error)?.message}</div>}
      {data?.available && <Frise />}
    </div>
  );
}
