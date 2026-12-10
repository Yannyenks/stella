// Curseurs fantômes : une couche transparente au-dessus de chaque écran, que les clics traversent,
// qui affiche où et quoi chaque agent fait. Alimentée par le flux d'événements de stella-core.
'use strict';

const path = require('path');
const { BrowserWindow, screen } = require('electron');

/**
 * @param {() => object | null} getClient renvoie le client stella-core courant (il change après un redémarrage)
 */
function createOverlay(getClient) {
  const windows = new Map();
  let unsubscribe = null;
  let retry = null;
  let closed = false;
  /** Dernier état d'arrêt affiché (null : inconnu, à renvoyer aux couches). */
  let shownStop = null;
  let shownDirect = null;
  let syncTimer = null;

  function openFor(display) {
    const { x, y, width, height } = display.bounds;
    const win = new BrowserWindow({
      x,
      y,
      width,
      height,
      transparent: true,
      frame: false,
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      show: false,
      webPreferences: { preload: path.join(__dirname, 'overlay-preload.js'), contextIsolation: true, sandbox: true },
    });
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true);
    win.loadFile(path.join(__dirname, 'overlay.html'));
    win.once('ready-to-show', () => win.showInactive());
    windows.set(display.id, { win, display });
  }

  function layout() {
    for (const { win } of windows.values()) if (!win.isDestroyed()) win.destroy();
    windows.clear();
    for (const display of screen.getAllDisplays()) openFor(display);
    shownStop = null; // nouvelles couches : l'état leur sera renvoyé
    shownDirect = null;
  }

  function sendStop(stopped) {
    if (shownStop === stopped) return;
    shownStop = stopped;
    for (const { win } of windows.values()) {
      if (!win.isDestroyed()) win.webContents.send('stella-overlay', { kind: stopped ? 'emergency_stop' : 'resume' });
    }
  }

  function sendDirect(active) {
    if (shownDirect === active) return;
    shownDirect = active;
    for (const { win } of windows.values()) {
      if (!win.isDestroyed()) win.webContents.send('stella-overlay', { kind: 'direct_mode', active });
    }
  }

  /**
   * Le bandeau suit l'état RÉEL de l'arbitre, relu toutes les 3 secondes : un arbitre redémarré
   * (sans arrêt) ou un événement « reprise » manqué ne laissent jamais le bandeau affiché à tort.
   */
  async function syncState() {
    clearTimeout(syncTimer);
    if (closed) return;
    const client = getClient();
    if (client) {
      try {
        const state = await client.getState();
        sendStop(Boolean(state.emergencyStop));
        sendDirect(Boolean(state.direct));
      } catch {
        // arbitre momentanément injoignable : on garde l'affichage actuel
      }
    }
    syncTimer = setTimeout(syncState, 3000);
    syncTimer.unref?.();
  }

  /** Les coordonnées de stella-core sont en pixels physiques : conversion en pixels de la couche. */
  function dispatch(event) {
    let payload;
    try {
      payload = { kind: event.kind, at: event.atMs, ...JSON.parse(event.json || '{}') };
    } catch {
      return;
    }
    if (payload.kind === 'emergency_stop' || payload.kind === 'resume') return sendStop(payload.kind === 'emergency_stop');
    if (payload.kind === 'direct_mode') return sendDirect(Boolean(payload.active));
    if (payload.x != null && payload.y != null) {
      const dip = process.platform === 'win32' ? screen.screenToDipPoint({ x: payload.x, y: payload.y }) : { x: payload.x, y: payload.y };
      const display = screen.getDisplayNearestPoint(dip);
      const target = windows.get(display.id);
      if (target && !target.win.isDestroyed()) {
        target.win.webContents.send('stella-overlay', { ...payload, x: dip.x - display.bounds.x, y: dip.y - display.bounds.y });
      }
      return;
    }
    for (const { win } of windows.values()) if (!win.isDestroyed()) win.webContents.send('stella-overlay', payload);
  }

  async function subscribe() {
    clearTimeout(retry);
    if (closed) return;
    const client = getClient();
    if (!client) {
      retry = setTimeout(subscribe, 2000);
      return;
    }
    try {
      unsubscribe = await client.events(dispatch);
      syncState();
    } catch {
      retry = setTimeout(subscribe, 2000);
    }
  }

  layout();
  screen.on('display-added', layout);
  screen.on('display-removed', layout);
  screen.on('display-metrics-changed', layout);
  subscribe();
  syncState();

  return {
    /** À rappeler après un redémarrage de stella-core. */
    resubscribe() {
      try {
        unsubscribe?.();
      } catch {
        /* flux déjà fermé */
      }
      shownStop = null;
      subscribe();
    },
    close() {
      closed = true;
      clearTimeout(retry);
      clearTimeout(syncTimer);
      try {
        unsubscribe?.();
      } catch {
        /* flux déjà fermé */
      }
      for (const { win } of windows.values()) if (!win.isDestroyed()) win.destroy();
    },
  };
}

module.exports = { createOverlay };
