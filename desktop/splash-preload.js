const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('stella', {
  onStatus: (callback) => ipcRenderer.on('statut', (_event, text) => callback(text)),
});
