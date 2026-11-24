/**
 * AD NOVA AI CODER — desktop shell.
 *
 * The desktop app is a native window around the same web client the browser
 * uses. It either starts a local AD NOVA server (when the Bun runtime is
 * available) or connects to an existing server URL, so the desktop and web
 * builds share one agent runtime and one design system.
 */
const { app, BrowserWindow, Menu, dialog, shell, ipcMain } = require('electron')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')

const isDev = !app.isPackaged
const DEFAULT_PORT = Number(process.env.ADNOVA_PORT || 4310)
let serverProcess = null
let mainWindow = null
let serverUrl = process.env.ADNOVA_URL || ''

function resourcesPath(...parts) {
  return app.isPackaged ? path.join(process.resourcesPath, ...parts) : path.join(__dirname, '..', ...parts)
}

function findBun() {
  const candidates = [
    process.env.BUN_PATH,
    path.join(process.env.HOME || '', '.bun', 'bin', 'bun'),
    '/usr/local/bin/bun',
    '/usr/bin/bun',
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      /* ignore */
    }
  }
  return null
}

function probe(url, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const request = http.get(`${url}/api/health`, { timeout: timeoutMs }, (res) => {
      res.resume()
      resolve(res.statusCode === 200)
    })
    request.on('error', () => resolve(false))
    request.on('timeout', () => {
      request.destroy()
      resolve(false)
    })
  })
}

async function waitForServer(url, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probe(url)) return true
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

async function startLocalServer() {
  const bun = findBun()
  if (!bun) return null
  const dataDir = path.join(app.getPath('userData'), 'adnova-data')
  const serverEntry = resourcesPath('server', 'src', 'index.ts')
  // Packaged builds ship web/dist at resources/web/dist; in a checkout the
  // client is built into adnova/web/dist.
  const webDist = app.isPackaged
    ? path.join(process.resourcesPath, 'web', 'dist')
    : path.join(__dirname, '..', 'web', 'dist')
  if (!fs.existsSync(serverEntry)) return null

  serverProcess = spawn(bun, [serverEntry], {
    cwd: path.dirname(serverEntry),
    env: {
      ...process.env,
      PORT: String(DEFAULT_PORT),
      HOST: '127.0.0.1',
      ADNOVA_DATA_DIR: dataDir,
      ADNOVA_PUBLIC_URL: `http://127.0.0.1:${DEFAULT_PORT}`,
      ADNOVA_WEB_DIST: webDist,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  serverProcess.stdout.on('data', (chunk) => process.stdout.write(`[server] ${chunk}`))
  serverProcess.stderr.on('data', (chunk) => process.stderr.write(`[server] ${chunk}`))
  serverProcess.on('exit', (code) => {
    serverProcess = null
    if (code && code !== 0 && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('adnova:server-exited', code)
    }
  })

  const url = `http://127.0.0.1:${DEFAULT_PORT}`
  return (await waitForServer(url)) ? url : null
}

function buildMenu() {
  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Open Project Folder…',
          accelerator: 'CmdOrCtrl+O',
          click: async () => {
            const result = await dialog.showOpenDialog({ properties: ['openDirectory'] })
            if (!result.canceled && result.filePaths[0] && mainWindow) {
              mainWindow.webContents.send('adnova:open-folder', result.filePaths[0])
            }
          },
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'AD NOVA documentation',
          click: () => shell.openExternal('https://github.com/codemods88/ad-nova-ai-coder'),
        },
        {
          label: 'About',
          click: () =>
            dialog.showMessageBox({
              type: 'info',
              title: 'AD NOVA AI CODER',
              message: `AD NOVA AI CODER ${app.getVersion()}`,
              detail:
                'Self-hosted AI coding environment by AD NOVA.\n' +
                'Includes software derived from Codebuff/Freebuff, licensed under Apache-2.0.',
            }),
        },
      ],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

async function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#070b14',
    title: 'AD NOVA AI CODER',
    icon: path.join(__dirname, 'build', 'icon.png'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  })
  mainWindow.once('ready-to-show', () => mainWindow.show())
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    shell.openExternal(target)
    return { action: 'deny' }
  })
  await mainWindow.loadURL(url)
}

app.whenReady().then(async () => {
  buildMenu()
  ipcMain.handle('adnova:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    serverUrl,
    dataDir: path.join(app.getPath('userData'), 'adnova-data'),
  }))

  if (!serverUrl) {
    const local = await startLocalServer()
    serverUrl = local || ''
  }

  if (!serverUrl) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['Quit', 'Open documentation'],
      defaultId: 0,
      title: 'AD NOVA server not found',
      message: 'AD NOVA AI CODER could not start its local server.',
      detail:
        'The desktop app needs the Bun runtime to run the local agent server, or an ADNOVA_URL pointing at an existing AD NOVA instance.\n\n' +
        'Install Bun (https://bun.sh) and restart, or set ADNOVA_URL.',
    })
    if (response === 1) {
      await shell.openExternal('https://github.com/codemods88/ad-nova-ai-coder/blob/main/INSTALLATION.md')
    }
    app.quit()
    return
  }

  await createWindow(serverUrl)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow(serverUrl)
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  if (serverProcess) {
    try {
      serverProcess.kill('SIGTERM')
    } catch {
      /* already gone */
    }
    serverProcess = null
  }
})

process.on('uncaughtException', (error) => {
  console.error('[adnova-desktop]', error)
})
