const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('academic', {
  login: system => ipcRenderer.invoke('academic:login', system),
  sync: options => ipcRenderer.invoke('academic:sync', options),
  logout: () => ipcRenderer.invoke('academic:logout'),
});
