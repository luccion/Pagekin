import { build } from 'esbuild'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const shim = path.join(root, 'web-host', 'electron-shim.ts')

export async function buildWebHost() {
  await build({
    absWorkingDir: root,
    entryPoints: {
      server: 'web-host/server.ts',
      gateway: 'web-host/gateway.ts',
      'project-sqlite-worker': 'electron/services/project-sqlite-worker.ts',
      'portable-export-worker': 'electron/services/portable-export-worker.ts',
    },
    outdir: 'dist-web',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: true,
    alias: { electron: shim },
    external: ['better-sqlite3', '@lancedb/lancedb', 'yauzl', 'electron-updater'],
    logLevel: 'info',
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildWebHost()
}
