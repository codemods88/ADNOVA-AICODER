import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { terminalUrl } from '../api'

export function TerminalView({ projectId, theme }: { projectId: string; theme: 'dark' | 'light' }) {
  const host = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)

  useEffect(() => {
    if (!host.current) return
    const term = new Terminal({
      convertEol: true,
      cursorBlink: true,
      fontSize: 13,
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Consolas, monospace',
      theme:
        theme === 'dark'
          ? { background: '#070c17', foreground: '#dbe6ff', cursor: '#4fd1ff', selectionBackground: '#1e3a5f' }
          : { background: '#ffffff', foreground: '#14213a', cursor: '#0b6bff', selectionBackground: '#cfe3ff' },
      scrollback: 4000,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host.current)
    fit.fit()
    termRef.current = term
    fitRef.current = fit

    let socket: WebSocket | null = null
    let closed = false
    try {
      socket = new WebSocket(terminalUrl(projectId))
      socket.onopen = () => term.writeln('\x1b[36mAD NOVA terminal\x1b[0m — commands run inside the project workspace\r\n')
      socket.onmessage = (message) => {
        try {
          const payload = JSON.parse(message.data as string)
          if (payload.type === 'output') term.write(payload.data)
          else if (payload.type === 'exit') term.writeln(`\r\n\x1b[33m[process exited: ${payload.code}]\x1b[0m\r\n`)
          else if (payload.type === 'error') term.writeln(`\r\n\x1b[31m${payload.message}\x1b[0m\r\n`)
        } catch {
          term.write(String(message.data))
        }
      }
      socket.onclose = () => {
        if (!closed) term.writeln('\r\n\x1b[90m[terminal disconnected]\x1b[0m')
      }
      term.onData((data) => {
        if (socket && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'input', data }))
        }
      })
    } catch (err) {
      term.writeln(`\x1b[31mCould not open terminal: ${String(err)}\x1b[0m`)
    }

    const onResize = () => {
      try {
        fit.fit()
      } catch {
        /* hidden */
      }
    }
    window.addEventListener('resize', onResize)
    const observer = new ResizeObserver(onResize)
    observer.observe(host.current)

    return () => {
      closed = true
      window.removeEventListener('resize', onResize)
      observer.disconnect()
      socket?.close()
      term.dispose()
      termRef.current = null
    }
  }, [projectId])

  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.theme =
      theme === 'dark'
        ? { background: '#070c17', foreground: '#dbe6ff', cursor: '#4fd1ff', selectionBackground: '#1e3a5f' }
        : { background: '#ffffff', foreground: '#14213a', cursor: '#0b6bff', selectionBackground: '#cfe3ff' }
  }, [theme])

  return <div className="terminal-host" ref={host} data-testid="terminal" />
}
