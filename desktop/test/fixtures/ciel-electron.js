// Lancé par phase6-ciel.test.js : affiche le banc d'essai de la vue Constellation dans une vraie
// fenêtre Electron (processeur graphique), puis renvoie les images/s mesurées par la scène.
const { app, BrowserWindow } = require('electron');

const page = process.argv[process.argv.length - 1];
const out = (line) => process.stdout.write(`${line}\n`);

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1280, height: 720, show: true, webPreferences: { backgroundThrottling: false } });
  win.webContents.on('console-message', (event) => out(`CONSOLE ${event.message ?? ''}`));
  await win.loadFile(page);
  setTimeout(async () => {
    const fps = await win.webContents.executeJavaScript('window.__stellaFps || []');
    const gpu = app.getGPUFeatureStatus();
    out(`RESULTAT ${JSON.stringify({ fps, webgl: gpu.webgl, webgl2: gpu.webgl2 })}`);
    app.quit();
  }, 9000);
});
