import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The Rust Axum sync server listens on 4311 by default. In dev, same-origin
// `/api` calls are proxied there so the default serverUrl ("") just works.
const apiTarget = process.env.CW_API ?? 'http://127.0.0.1:4311'

export default defineConfig({
  plugins: [react()],
  // Relative base lets the bundle load from Tauri (tauri://) and file-less hosts.
  base: './',
  server: {
    port: 5317,
    proxy: {
      '/api': { target: apiTarget, changeOrigin: true, ws: false },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
})
