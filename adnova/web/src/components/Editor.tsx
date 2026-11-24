import { useEffect, useRef } from 'react'
import * as monaco from 'monaco-editor'
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import jsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker'
import cssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker'
import htmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker'
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker'

self.MonacoEnvironment = {
  getWorker(_moduleId: string, label: string) {
    switch (label) {
      case 'json':
        return new jsonWorker()
      case 'css':
      case 'scss':
      case 'less':
        return new cssWorker()
      case 'html':
      case 'handlebars':
      case 'razor':
        return new htmlWorker()
      case 'typescript':
      case 'javascript':
        return new tsWorker()
      default:
        return new editorWorker()
    }
  },
}

monaco.editor.defineTheme('adnova-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [
    { token: 'comment', foreground: '6f7f9f', fontStyle: 'italic' },
    { token: 'keyword', foreground: '7fb4ff' },
    { token: 'string', foreground: '7fe0b0' },
    { token: 'number', foreground: 'ffcf7a' },
    { token: 'type', foreground: 'c3a6ff' },
  ],
  colors: {
    'editor.background': '#0b1222',
    'editor.lineHighlightBackground': '#131d33',
    'editorLineNumber.foreground': '#3f5175',
    'editorIndentGuide.background1': '#16223a',
    'editorGutter.background': '#0b1222',
    'editor.selectionBackground': '#1d3a63',
  },
})

monaco.editor.defineTheme('adnova-light', {
  base: 'vs',
  inherit: true,
  rules: [
    { token: 'comment', foreground: '6b7a90', fontStyle: 'italic' },
    { token: 'keyword', foreground: '0b52d6' },
    { token: 'string', foreground: '0a7a51' },
    { token: 'number', foreground: 'a35a00' },
  ],
  colors: {
    'editor.background': '#ffffff',
    'editor.lineHighlightBackground': '#f1f5fc',
    'editorLineNumber.foreground': '#9aa8bd',
  },
})

const LANGUAGES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  css: 'css',
  scss: 'scss',
  html: 'html',
  md: 'markdown',
  py: 'python',
  rs: 'rust',
  go: 'go',
  sql: 'sql',
  sh: 'shell',
  bash: 'shell',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  svg: 'xml',
  xml: 'xml',
  dockerfile: 'dockerfile',
}

export function languageFor(path: string): string {
  const name = path.split('/').pop() ?? ''
  if (name.toLowerCase() === 'dockerfile') return 'dockerfile'
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  return LANGUAGES[ext] ?? 'plaintext'
}

export function CodeEditor({
  path,
  value,
  theme,
  readOnly,
  onChange,
  onSave,
}: {
  path: string
  value: string
  theme: 'dark' | 'light'
  readOnly?: boolean
  onChange: (value: string) => void
  onSave?: () => void
}) {
  const container = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const onChangeRef = useRef(onChange)
  const onSaveRef = useRef(onSave)
  onChangeRef.current = onChange
  onSaveRef.current = onSave

  useEffect(() => {
    if (!container.current) return
    const editor = monaco.editor.create(container.current, {
      value,
      language: languageFor(path),
      theme: theme === 'dark' ? 'adnova-dark' : 'adnova-light',
      automaticLayout: true,
      fontSize: 13.5,
      lineHeight: 22,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      smoothScrolling: true,
      renderWhitespace: 'selection',
      tabSize: 2,
      padding: { top: 12, bottom: 12 },
      readOnly: readOnly ?? false,
      scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
    })
    editorRef.current = editor
    const subscription = editor.onDidChangeModelContent(() => {
      onChangeRef.current(editor.getValue())
    })
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      onSaveRef.current?.()
    })
    return () => {
      subscription.dispose()
      editor.dispose()
      editorRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path])

  useEffect(() => {
    const editor = editorRef.current
    if (!editor) return
    const model = editor.getModel()
    if (!model) return
    if (model.getValue() !== value) editor.setValue(value)
    monaco.editor.setModelLanguage(model, languageFor(path))
  }, [value, path])

  useEffect(() => {
    monaco.editor.setTheme(theme === 'dark' ? 'adnova-dark' : 'adnova-light')
  }, [theme])

  return <div className="editor-host" ref={container} data-testid="code-editor" />
}
