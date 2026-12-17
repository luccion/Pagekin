import { build as viteBuild } from 'vite'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildWebHost } from './build-web-host.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
process.chdir(root)

await viteBuild({ configFile: path.join(root, 'vite.web.config.ts'), mode: 'production' })
await buildWebHost()
console.info('[build:web] renderer 已输出到 dist/，web host 已输出到 dist-web/')
