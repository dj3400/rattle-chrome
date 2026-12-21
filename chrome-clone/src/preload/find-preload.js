'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('findbar', {
  send: (message) => ipcRenderer.send('find:command', message),
  onOpen: (callback) => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('find:result', listener);
    return () => ipcRenderer.removeListener('find:result', listener);
  },
});
