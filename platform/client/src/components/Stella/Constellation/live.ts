import { useEffect, useState, useSyncExternalStore } from 'react';
import { request } from 'librechat-data-provider';

/** Événement de stella-core (action, permission, branches, emergency_stop, resume…). */
export type LiveEvent = { kind: string; at: number; data: Record<string, unknown> };
type FrameWatch = { width: number; fps: number; listeners: Set<(url: string) => void>; url: string | null };

/**
 * Canal en direct unique du tableau de bord : événements poussés et images des fenêtres suivies.
 * Une seule connexion par onglet, rouverte automatiquement ; tant qu'elle est fermée, les vues
 * retombent sur l'interrogation périodique.
 */
class LiveChannel {
  private ws: WebSocket | null = null;
  private retry = 1000;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private users = 0;
  private events = new Set<(e: LiveEvent) => void>();
  private frames = new Map<number, FrameWatch>();
  private statusListeners = new Set<() => void>();
  connected = false;

  acquire() {
    this.users++;
    if (this.users === 1) this.open();
  }

  release() {
    this.users = Math.max(0, this.users - 1);
    if (this.users === 0) {
      if (this.timer) clearTimeout(this.timer);
      this.ws?.close();
      this.ws = null;
      this.setConnected(false);
    }
  }

  private setConnected(value: boolean) {
    this.connected = value;
    this.statusListeners.forEach((l) => l());
  }

  subscribeStatus = (listener: () => void) => {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  };

  private async open() {
    if (this.ws || this.users === 0) return;
    try {
      const { ticket, path } = (await request.post('/api/stella/constellation/ticket', {})) as { ticket: string; path: string };
      if (this.users === 0) return;
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${proto}://${window.location.host}${path}?ticket=${encodeURIComponent(ticket)}`);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      ws.onopen = () => {
        this.retry = 1000;
        this.setConnected(true);
        this.frames.forEach((w, id) => this.send({ type: 'watch', window: id, width: w.width, fps: w.fps }));
      };
      ws.onmessage = (msg) => this.receive(msg.data);
      ws.onclose = () => {
        this.ws = null;
        this.setConnected(false);
        this.schedule();
      };
    } catch {
      this.schedule();
    }
  }

  private schedule() {
    if (this.users === 0 || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.open();
    }, this.retry);
    this.retry = Math.min(this.retry * 2, 15_000);
  }

  private send(msg: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private receive(data: unknown) {
    if (data instanceof ArrayBuffer) {
      const window = new DataView(data).getUint32(0);
      const watch = this.frames.get(window);
      if (!watch) return;
      const url = URL.createObjectURL(new Blob([data.slice(4)], { type: 'image/jpeg' }));
      const previous = watch.url;
      watch.url = url;
      watch.listeners.forEach((l) => l(url));
      // L'ancienne image est libérée une fois la nouvelle affichée.
      if (previous) setTimeout(() => URL.revokeObjectURL(previous), 1000);
      return;
    }
    try {
      const msg = JSON.parse(String(data));
      if (msg.type === 'event') this.events.forEach((l) => l({ kind: msg.kind, at: msg.at, data: msg.data ?? {} }));
      else if (msg.type === 'voice') window.dispatchEvent(new CustomEvent('stella-voice', { detail: msg }));
      else if (msg.type === 'validation') window.dispatchEvent(new CustomEvent('stella-validation', { detail: msg }));
      else if (msg.type === 'mission') window.dispatchEvent(new CustomEvent('stella-mission', { detail: msg }));
    } catch {
      // message illisible : ignoré
    }
  }

  onEvent(listener: (e: LiveEvent) => void) {
    this.events.add(listener);
    return () => {
      this.events.delete(listener);
    };
  }

  /** Suit une fenêtre ; plusieurs vues partagent le même flux, au débit le plus élevé demandé. */
  watch(window: number, width: number, fps: number, listener: (url: string) => void) {
    let watch = this.frames.get(window);
    if (!watch) {
      watch = { width, fps, listeners: new Set(), url: null };
      this.frames.set(window, watch);
    }
    watch.width = Math.max(watch.width, width);
    watch.fps = Math.max(watch.fps, fps);
    watch.listeners.add(listener);
    if (watch.url) listener(watch.url);
    this.send({ type: 'watch', window, width: watch.width, fps: watch.fps });
    return () => {
      const w = this.frames.get(window);
      if (!w) return;
      w.listeners.delete(listener);
      if (!w.listeners.size) {
        this.frames.delete(window);
        this.send({ type: 'unwatch', window });
        if (w.url) URL.revokeObjectURL(w.url);
      }
    };
  }
}

export const live = new LiveChannel();

/** Garde le canal ouvert tant que le composant est affiché ; renvoie son état. */
export function useLiveChannel() {
  useEffect(() => {
    live.acquire();
    return () => live.release();
  }, []);
  return useSyncExternalStore(live.subscribeStatus, () => live.connected);
}

export function useLiveEvents(listener: (e: LiveEvent) => void) {
  useEffect(() => live.onEvent(listener), [listener]);
}

/** Image en direct d'une fenêtre par le canal (null tant qu'aucune image n'est arrivée). */
export function useLiveFrame(window: number | undefined, width: number, fps: number, enabled = true) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!window || !enabled) return;
    setUrl(null);
    return live.watch(window, width, fps, setUrl);
  }, [window, width, fps, enabled]);
  return url;
}
