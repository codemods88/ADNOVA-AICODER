import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './styles.css'

const stored = localStorage.getItem('adnova.theme')
const prefersLight = window.matchMedia?.('(prefers-color-scheme: light)').matches
document.documentElement.dataset.theme = stored ?? (prefersLight ? 'light' : 'dark')

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
