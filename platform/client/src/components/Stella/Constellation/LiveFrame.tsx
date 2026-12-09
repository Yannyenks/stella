import { useEffect, useRef, useState } from 'react';
import { request } from 'librechat-data-provider';

/** Vignette en direct d'une fenêtre : 5 images/s, ou plus en vue agrandie ; rien n'est
 *  retransmis si l'image n'a pas changé (le serveur répond 204). */
export function LiveFrame({ window, wide }: { window: number; wide: boolean }) {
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
