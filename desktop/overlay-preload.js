const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('stellaOverlay', {
  onEvent: (callback) => ipcRenderer.on('stella-overlay', (_event, payload) => callback(payload)),
});
