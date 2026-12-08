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
  }

  /** Les coordonnées de stella-core sont en pixels physiques : conversion en pixels de la couche. */
  function dispatch(event) {
    let payload;
    try {
      payload = { kind: event.kind, at: event.atMs, ...JSON.parse(event.json || '{}') };
    } catch {
      return;
    }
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
    } catch {
      retry = setTimeout(subscribe, 2000);
    }
  }

  layout();
  screen.on('display-added', layout);
  screen.on('display-removed', layout);
  screen.on('display-metrics-changed', layout);
  subscribe();

  return {
    /** À rappeler après un redémarrage de stella-core. */
    resubscribe() {
      try {
        unsubscribe?.();
      } catch {
        /* flux déjà fermé */
      }
      subscribe();
    },
    close() {
      closed = true;
      clearTimeout(retry);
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
