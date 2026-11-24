import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const apiTarget = process.env.ADNOVA_API_URL ?? 'http://127.0.0.1:4310'

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5273,
    // Dev-only proxy so the browser only ever talks to one origin.
    proxy: {
      '/api': { target: apiTarget, changeOrigin: false },
      '/ws': { target: apiTarget.replace('http', 'ws'), ws: true },
    },
    allowedHosts: (process.env.ADNOVA_ALLOWED_HOSTS ?? '').split(',').filter(Boolean),
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      output: {
        manualChunks: {
          monaco: ['monaco-editor'],
        },
      },
    },
  },
})
