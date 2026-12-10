// Application de bureau STELLA : démarre les services, affiche STELLA dans sa propre fenêtre,
// reste disponible près de l'horloge, et arrête tout proprement en quittant.
const path = require('path');
const { app, BrowserWindow, Menu, Tray, nativeImage, shell, dialog, ipcMain, session } = require('electron');
const { createServices } = require('./services');
const { createOverlay } = require('./overlay');

const URL = 'http://localhost:3080';
const ICON = path.join(__dirname, 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let splash = null;
  let win = null;
  let tray = null;
  let quitting = false;
  let overlay = null;

  const services = createServices({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    userData: app.getPath('userData'),
    devRoot: path.resolve(__dirname, '..'),
    onStatus: (text) => splash?.webContents.send('statut', text),
    // stella-core relancé : la couche des curseurs se réabonne à ses événements.
    onCoreReady: () => overlay?.resubscribe(),
  });

  function showMain() {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return;
    }
    win = new BrowserWindow({
      width: 1360,
      height: 880,
      minWidth: 420,
      minHeight: 560,
      title: 'STELLA',
      icon: ICON,
      show: false,
      backgroundColor: '#0e0720',
      autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, sandbox: true, spellcheck: true },
    });
    win.loadURL(URL);
    win.once('ready-to-show', () => {
      win.show();
      splash?.close();
      splash = null;
    });
    // Les liens externes s'ouvrent dans le navigateur ; les pages STELLA restent dans l'application.
    win.webContents.setWindowOpenHandler(({ url }) => {
      // Lien interne à STELLA : dans la même fenêtre, jamais une nouvelle.
      if (url.startsWith(URL)) {
        win.loadURL(url);
        return { action: 'deny' };
      }
      shell.openExternal(url);
      return { action: 'deny' };
    });
    win.on('close', (event) => {
      if (!quitting) {
        event.preventDefault();
        win.hide();
      }
    });
  }

  function createTray() {
    tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
    tray.setToolTip('STELLA');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Ouvrir STELLA', click: showMain },
        { label: 'Mode contrôle', click: () => (showMain(), win.loadURL(`${URL}/controle`)) },
        // Lever l'arrêt d'urgence (Ctrl+Alt+Échap, souris secouée, « stop ») : les agents reprennent.
        { label: 'Reprendre les agents (lever l’arrêt d’urgence)', click: () => services.core()?.client?.resume().catch(() => undefined) },
        { type: 'separator' },
        { label: 'Lancer au démarrage de l’ordinateur', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }) },
        { label: 'Ouvrir le dossier des journaux', click: () => shell.openPath(services.layout.logs) },
        { type: 'separator' },
        { label: 'Quitter STELLA', click: () => app.quit() },
      ]),
    );
    tray.on('click', showMain);
  }

  app.on('second-instance', showMain);

  app.whenReady().then(async () => {
    // Interface toujours à jour : l'ancienne version gardée hors ligne par le navigateur intégré
    // (cache du service worker) ne doit jamais s'afficher après une mise à jour de STELLA.
    await session.defaultSession.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] }).catch(() => undefined);
    Menu.setApplicationMenu(null);
    splash = new BrowserWindow({
      width: 460,
      height: 300,
      frame: false,
      resizable: false,
      center: true,
      icon: ICON,
      backgroundColor: '#0e0720',
      webPreferences: { preload: path.join(__dirname, 'splash-preload.js'), contextIsolation: true, sandbox: true },
    });
    splash.loadFile(path.join(__dirname, 'splash.html'));
    createTray();
    try {
      await services.start();
      if (services.core()) overlay = createOverlay(() => services.core()?.client ?? null);
      showMain();
    } catch (error) {
      splash?.close();
      await dialog.showMessageBox({
        type: 'error',
        title: 'STELLA',
        message: 'STELLA n’a pas pu démarrer.',
        detail: `${error.message}\n\nLes journaux sont dans : ${services.layout.logs}`,
        buttons: ['Fermer'],
      });
      app.quit();
    }
  });

  app.on('before-quit', async (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    tray?.destroy();
    overlay?.close();
    try {
      await services.stop();
    } finally {
      app.exit(0);
    }
  });

  app.on('window-all-closed', () => {
    /* STELLA reste disponible près de l'horloge */
  });

  ipcMain.handle('version', () => app.getVersion());
}
