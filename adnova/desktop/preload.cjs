const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('adnovaDesktop', {
  isDesktop: true,
  info: () => ipcRenderer.invoke('adnova:info'),
  onOpenFolder: (callback) => {
    const listener = (_event, folder) => callback(folder)
    ipcRenderer.on('adnova:open-folder', listener)
    return () => ipcRenderer.removeListener('adnova:open-folder', listener)
  },
  onServerExited: (callback) => {
    const listener = (_event, code) => callback(code)
    ipcRenderer.on('adnova:server-exited', listener)
    return () => ipcRenderer.removeListener('adnova:server-exited', listener)
  },
})
