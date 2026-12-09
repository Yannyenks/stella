import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { request } from 'librechat-data-provider';
import { live, useLiveFrame } from './live';

/** Secours sans canal en direct : interrogation, le serveur répond 204 si rien n'a changé. */
function usePolledFrame(window: number, width: number, fps: number, enabled: boolean) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const urlRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (document.hidden) {
        timer = setTimeout(tick, 1000);
        return;
      }
      try {
        const res = await request.getResponse<Blob>(`/api/stella/constellation/frame/${window}?w=${width}`, { responseType: 'blob' });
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
      if (!stopped) timer = setTimeout(tick, Math.round(1000 / fps));
    };
    tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [window, width, fps, enabled]);

  useEffect(
    () => () => {
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    },
    [],
  );
  return { src, failed };
}

/** Vignette en direct d'une fenêtre. Par le canal en direct (images poussées seulement quand elles
 *  changent) ; sinon par interrogation. `fps` : 5 en vignette, jusqu'à 30 en Focus. */
export function LiveFrame({ window, wide, fps }: { window: number; wide: boolean; fps?: number }) {
  const connected = useSyncExternalStore(live.subscribeStatus, () => live.connected);
  const width = wide ? 1280 : 480;
  const rate = fps ?? (wide ? 15 : 5);
  const pushed = useLiveFrame(window, width, rate, connected);
  const polled = usePolledFrame(window, width, Math.min(rate, 10), !connected);
  const src = connected ? pushed : polled.src;

  if (!connected && polled.failed && !src) return <div className="cst-frame cst-frame-empty">Fenêtre fermée ou impossible à capturer</div>;
  return src ? <img className="cst-frame" src={src} alt="Vue en direct de la fenêtre de l’agent" /> : <div className="cst-frame cst-frame-empty">Connexion…</div>;
}
