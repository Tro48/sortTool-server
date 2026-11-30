import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import vueDevTools from 'vite-plugin-vue-devtools'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    vue(),
    vueDevTools(),
  ],
  build: {
    target: ['chrome109', 'edge109', 'firefox115', 'safari15.4'],
  },
  server: {
    proxy: {
      '/api': { target: 'http://127.0.0.1:5050', changeOrigin: false },
      '/socket.io': { target: 'http://127.0.0.1:5050', changeOrigin: false, ws: true },
    },
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    },
  },
})
