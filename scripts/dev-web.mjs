import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildWebHost } from './build-web-host.mjs'
import { setup as setupWindowsFileHelper } from './build-windows-safe-file-system.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
process.chdir(root)

setupWindowsFileHelper()
await buildWebHost()

const children = []
function run(label, command, args, env = {}) {
  const child = spawn(command, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } })
  children.push(child)
  child.on('exit', code => {
    if (stopping) return
    console.error(`[dev:web] ${label} 已退出（code ${code ?? 0}）`)
    shutdown()
  })
  return child
}

let stopping = false
function shutdown() {
  if (stopping) return
  stopping = true
  for (const child of children) {
    if (!child.killed) child.kill()
  }
  setTimeout(() => process.exit(0), 300)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

async function waitForServer(url, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (stopping) return false
    try {
      const response = await fetch(url)
      if (response.ok) return true
    } catch { /* not up yet */ }
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  return false
}

run('web host', process.execPath, ['dist-web/server.js'])
const serverUrl = `http://127.0.0.1:${process.env.PORT ?? process.env.PAGEKIN_PORT ?? 5182}/api/health`
if (await waitForServer(serverUrl)) {
  run('vite', process.execPath, ['node_modules/vite/bin/vite.js', '--config', 'vite.web.config.ts'])
} else if (!stopping) {
  console.error('[dev:web] web host 未在限定时间内就绪')
  shutdown()
}
