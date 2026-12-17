import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8'))
const buildDate = { __BUILD_DATE__: JSON.stringify(new Date().toISOString().slice(0, 10)) }

// Browser-only dev preview: skips vite-plugin-electron and installs the
// in-memory IPC bridge from src/dev/web-bridge.ts. Not used by desktop releases.
export default defineConfig({
  base: process.env.PAGEKIN_BASE ?? './',
  plugins: [tailwindcss(), react()],
  publicDir: 'public',
  server: {
    host: '127.0.0.1',
    port: 5181,
    strictPort: true,
    open: true,
    proxy: {
      '/api': {
        target: process.env.PAGEKIN_SERVER_URL ?? 'http://127.0.0.1:5182',
        changeOrigin: true,
      },
    },
    watch: {
      ignored: ['**/docs/**']
    }
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __PAGEKIN_WEB__: 'true',
    ...buildDate
  },
  optimizeDeps: {
    entries: ['index.html', 'src/**/*.{ts,tsx}']
  }
})
