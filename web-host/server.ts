import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import {
  app, createWebClient, currentClientStorage, ipcMain, removeWebClient,
  setRendererUrl, type DialogRequest, type WebClientHandle,
} from './electron-shim'

const MARK = '__pagekin__'

function encodeValue(value: unknown): unknown {
  if (value === undefined) return { [MARK]: 'undefined' }
  if (Buffer.isBuffer(value)) return { [MARK]: 'buffer', data: value.toString('base64') }
  if (value instanceof Uint8Array) return { [MARK]: 'bytes', data: Buffer.from(value).toString('base64') }
  if (Array.isArray(value)) return value.map(encodeValue)
  if (value instanceof Date) return { [MARK]: 'date', value: value.toISOString() }
  if (typeof value === 'bigint') return { [MARK]: 'bigint', value: value.toString() }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) out[key] = encodeValue(entry)
    return out
  }
  return value
}

function decodeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeValue)
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const marker = record[MARK]
    if (typeof marker === 'string') {
      if (marker === 'undefined') return undefined
      if (marker === 'buffer') return Buffer.from(String(record.data), 'base64')
      if (marker === 'bytes') return new Uint8Array(Buffer.from(String(record.data), 'base64'))
      if (marker === 'date') return new Date(String(record.value))
      if (marker === 'bigint') return BigInt(String(record.value))
    }
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(record)) out[key] = decodeValue(entry)
    return out
  }
  return value
}

interface ClientConnection {
  clientId: string
  handle: WebClientHandle | null
  streams: Set<http.ServerResponse>
  pending: Array<{ channel: string; args: unknown[] }>
  dialogWaiters: Map<string, (result: Record<string, unknown>) => void>
}

const connections = new Map<string, ClientConnection>()

function connectionFor(clientId: string): ClientConnection {
  let connection = connections.get(clientId)
  if (!connection) {
    connection = { clientId, handle: null, streams: new Set(), pending: [], dialogWaiters: new Map() }
    connections.set(clientId, connection)
  }
  return connection
}

function writeStream(stream: http.ServerResponse, channel: string, args: unknown[]) {
  try {
    stream.write(`data: ${JSON.stringify(encodeValue({ channel, args }))}\n\n`)
  } catch { /* stream closed */ }
}

function sendToClient(connection: ClientConnection, channel: string, args: unknown[]) {
  if (connection.streams.size === 0) {
    connection.pending.push({ channel, args })
    return
  }
  for (const stream of connection.streams) writeStream(stream, channel, args)
}

function requestDialog(connection: ClientConnection, request: DialogRequest): Promise<Record<string, unknown>> {
  return new Promise(resolve => {
    const id = randomUUID()
    const timer = setTimeout(() => {
      if (connection.dialogWaiters.delete(id)) resolve({ canceled: true })
    }, 300_000)
    connection.dialogWaiters.set(id, result => {
      clearTimeout(timer)
      resolve(result)
    })
    sendToClient(connection, '__pagekin_dialog__', [{ id, request }])
  })
}

function ensureHandle(connection: ClientConnection): WebClientHandle {
  if (connection.handle && !connection.handle.sender.isDestroyed()) return connection.handle
  connection.handle = createWebClient(
    connection.clientId,
    (channel, args) => sendToClient(connection, channel, args),
    request => requestDialog(connection, request),
  )
  return connection.handle
}

// --- data directories and startup runtime ----------------------------------

const dataDir = path.resolve(process.env.PAGEKIN_DATA_DIR ?? path.join(os.homedir(), '.pagekin'))
const libraryRoot = path.resolve(process.env.PAGEKIN_LIBRARY_ROOT ?? path.join(dataDir, 'books'))
process.env.PAGEKIN_DATA_DIR ??= dataDir
process.env.PAGEKIN_APP_DATA ??= dataDir
process.env.PAGEKIN_USER_DATA ??= path.join(dataDir, 'ai-novel-writer')
process.env.AI_NOVEL_APP_DATA_HOME ??= path.join(dataDir, 'global')
process.env.AI_NOVEL_LEGACY_SOURCE_HOME ??= path.join(dataDir, 'legacy')
process.env.PAGEKIN_LIBRARY_ROOT = libraryRoot
// 网页版：作品只存放在默认目录，不向用户暴露或记住任何保存路径。
process.env.PAGEKIN_WEB_MODE ??= '1'
fs.mkdirSync(libraryRoot, { recursive: true })

const port = Number(process.env.PORT ?? process.env.PAGEKIN_PORT ?? 5182)
const host = process.env.HOST ?? '0.0.0.0'
const rendererUrl = process.env.PAGEKIN_RENDERER_URL ?? `http://127.0.0.1:${port}/`
setRendererUrl(rendererUrl)

let startupReady = false
let startupGeneration = ''

async function bootstrapRuntime() {
  const { resolveGlobalDataRoots } = await import('../electron/services/app-data-locator')
  const { runGlobalDataMigration, activateGlobalData } = await import('../electron/services/global-data-migration')
  const { ensureVelaHome, VELA_HOME } = await import('../electron/utils/config-utils')
  const { normalizeGlobalPrompts } = await import('../electron/services/prompt-file-normalization')
  const { applySavedNetworkProxy } = await import('../electron/network-proxy')
  const { registerStartupController } = await import('../electron/controllers/startup-controller')
  const { guardIpcRegistration, rejectUnlistedIpc, handle } = await import('../electron/ipc/handle')
  const { missingFileHelper } = await import('../electron/security/windows-safe-file-system')
  const { registerIPCHandlers } = await import('../electron/ipc-handlers')
  const { registerMCPHandlers } = await import('../electron/mcp/mcp-ipc-bridge')
  const { registerUpdateController } = await import('../electron/controllers/update-controller')

  const migrated = runGlobalDataMigration({
    ...resolveGlobalDataRoots(app.getPath('userData'), () => app.getPath('appData')),
    exclusiveAccess: true,
  })
  if (migrated.state !== 'ready') {
    throw new Error(`GLOBAL_DATA_NOT_READY:${migrated.state === 'blocked' ? migrated.code : 'unknown'}`)
  }
  activateGlobalData(migrated)
  ensureVelaHome()
  normalizeGlobalPrompts(path.join(VELA_HOME, 'prompts'))
  applySavedNetworkProxy()
  startupGeneration = migrated.globalGeneration

  guardIpcRegistration(ipcMain as never, rejectUnlistedIpc(false))
  registerStartupController({
    ipc: { handle },
    getTrustedSender: () => currentClientStorage.getStore()?.sender ?? null,
    rendererUrl,
    getGlobalGeneration: () => startupGeneration || null,
    getBlockedCode: () => undefined,
    getMissingFileHelper: () => missingFileHelper(),
    openFileHelperGuide: async () => undefined,
    getMigrationNotice: () => ({
      legacySourceIgnored: migrated.legacySourceIgnored,
      preservedUnknownCount: migrated.preservedUnknownCount,
    }),
  })
  registerIPCHandlers()
  registerMCPHandlers()
  const disabledUpdateState = { status: 'disabled' as const, currentVersion: app.getVersion(), isReminderDeferred: false }
  registerUpdateController({
    getState: () => disabledUpdateState,
    checkManually: async () => ({ success: false, checked: false, updateAvailable: false, state: disabledUpdateState }),
    downloadUpdate: async () => ({ success: false, state: disabledUpdateState }),
    openRelease: async () => ({ success: false, state: disabledUpdateState }),
    deferReminder: async () => ({ success: false, state: disabledUpdateState }),
    requestInstall: async () => ({ success: false, state: disabledUpdateState }),
    subscribe: () => () => undefined,
  }, { ipc: { handle }, publish: () => undefined })
  startupReady = true
  console.info(`[web-host] 全局数据已就绪：${VELA_HOME} (generation ${migrated.globalGeneration})`)
}

// --- HTTP helpers ----------------------------------------------------------

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
}

function readJsonBody(req: http.IncomingMessage, limit = 128 * 1024 * 1024): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('REQUEST_BODY_TOO_LARGE'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try { resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch (error) { reject(error) }
    })
    req.on('error', reject)
  })
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(encodeValue(payload))
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

function resolveWithinLibraryRoot(requested: string | null): string {
  const realRoot = fs.realpathSync(libraryRoot)
  const target = path.resolve(requested && requested.trim() !== '' ? requested : realRoot)
  const relative = path.relative(realRoot, target)
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw Object.assign(new Error('PATH_OUTSIDE_LIBRARY_ROOT'), { status: 403 })
  if (!fs.existsSync(target)) throw Object.assign(new Error('PATH_NOT_FOUND'), { status: 404 })
  if (!fs.statSync(target).isDirectory()) throw Object.assign(new Error('PATH_NOT_A_DIRECTORY'), { status: 400 })
  return target
}

function handleFsList(res: http.ServerResponse, url: URL) {
  try {
    const target = resolveWithinLibraryRoot(url.searchParams.get('path'))
    const entries = fs.readdirSync(target, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => ({ name: entry.name, path: path.join(target, entry.name) }))
      .sort((left, right) => left.name.localeCompare(right.name))
    const root = fs.realpathSync(libraryRoot)
    const parent = path.resolve(target) === root ? null : path.dirname(target)
    sendJson(res, 200, { root, path: target, parent, entries })
  } catch (error) {
    const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : 500
    sendJson(res, status, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

function serveStatic(res: http.ServerResponse, pathname: string, staticRoot: string): boolean {
  let target = path.resolve(staticRoot, `.${decodeURIComponent(pathname)}`)
  const relative = path.relative(staticRoot, target)
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) target = path.join(staticRoot, 'index.html')
  if (!fs.existsSync(target)) return false
  const body = fs.readFileSync(target)
  res.writeHead(200, {
    'Content-Type': CONTENT_TYPES[path.extname(target).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': target.endsWith('index.html') ? 'no-cache' : 'public, max-age=3600',
  })
  res.end(body)
  return true
}

const staticRoot = path.resolve(process.env.PAGEKIN_STATIC_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist'))

// --- HTTP server -----------------------------------------------------------

const server = http.createServer((req, res) => {
  void (async () => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)

      if (url.pathname === '/api/health') {
        if (!startupReady) {
          sendJson(res, 503, { ok: false, ready: false, error: 'STARTING' })
          return
        }
        sendJson(res, 200, { ok: true, version: app.getVersion(), ready: true, generation: startupGeneration })
        return
      }
      if (url.pathname === '/api/fs/list' && req.method === 'GET') {
        handleFsList(res, url)
        return
      }
      if (url.pathname === '/api/events' && req.method === 'GET') {
        const clientId = url.searchParams.get('clientId')
        if (!clientId) { sendJson(res, 400, { ok: false, error: 'CLIENT_ID_REQUIRED' }); return }
        const connection = connectionFor(clientId)
        ensureHandle(connection)
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        connection.streams.add(res)
        res.write(': connected\n\n')
        for (const message of connection.pending.splice(0)) writeStream(res, message.channel, message.args)
        const keepAlive = setInterval(() => { try { res.write(': ping\n\n') } catch { /* closed */ } }, 15_000)
        req.on('close', () => {
          clearInterval(keepAlive)
          connection.streams.delete(res)
          if (connection.streams.size === 0) removeWebClient(clientId)
        })
        return
      }
      if (url.pathname === '/api/invoke' && req.method === 'POST') {
        const body = await readJsonBody(req)
        const clientId = typeof body.clientId === 'string' ? body.clientId : ''
        const channel = typeof body.channel === 'string' ? body.channel : ''
        const args = Array.isArray(body.args) ? decodeValue(body.args) as unknown[] : []
        if (!clientId || !channel) { sendJson(res, 400, { ok: false, error: 'INVALID_INVOKE_REQUEST' }); return }
        const handler = ipcMain.getHandler(channel)
        if (!handler) { sendJson(res, 404, { ok: false, error: `No handler registered for '${channel}'` }); return }
        const connection = connectionFor(clientId)
        const handle = ensureHandle(connection)
        const event = { sender: handle.sender, senderFrame: handle.sender.mainFrame }
        try {
          const value = await currentClientStorage.run(handle, () => Promise.resolve(handler(event, ...args)))
          sendJson(res, 200, { ok: true, value })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          sendJson(res, 200, { ok: false, error: message })
        }
        return
      }
      if (url.pathname === '/api/dialog-reply' && req.method === 'POST') {
        const body = await readJsonBody(req)
        const connection = connections.get(typeof body.clientId === 'string' ? body.clientId : '')
        const waiter = connection?.dialogWaiters.get(String(body.id ?? ''))
        if (connection && typeof body.id === 'string') connection.dialogWaiters.delete(body.id)
        waiter?.(body.result && typeof body.result === 'object' ? body.result as Record<string, unknown> : { canceled: true })
        sendJson(res, 200, { ok: true })
        return
      }
      if (url.pathname.startsWith('/api/')) {
        sendJson(res, 404, { ok: false, error: 'NOT_FOUND' })
        return
      }
      if (!serveStatic(res, url.pathname === '/' ? '/index.html' : url.pathname, staticRoot)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Pagekin web host is running. Renderer assets are not built (dist/).')
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: message })
      else res.end()
    }
  })()
})

const socketPath = process.env.PAGEKIN_SOCKET || null

async function main() {
  await bootstrapRuntime()
  if (socketPath) {
    try { fs.rmSync(socketPath, { force: true }) } catch { /* ignore */ }
    server.listen(socketPath, () => {
      try { fs.chmodSync(socketPath, 0o600) } catch { /* ignore */ }
      console.info(`[web-host] Pagekin web host listening on unix:${socketPath} (data: ${dataDir}, books: ${libraryRoot})`)
    })
    return
  }
  server.listen(port, host, () => {
    console.info(`[web-host] Pagekin web host listening on http://${host}:${port} (data: ${dataDir}, books: ${libraryRoot})`)
  })
}

function shutdown() {
  for (const connection of connections.values()) {
    for (const stream of connection.streams) stream.end()
  }
  server.close(() => {
    if (socketPath) { try { fs.rmSync(socketPath, { force: true }) } catch { /* ignore */ } }
    process.exit(0)
  })
  setTimeout(() => process.exit(0), 2000).unref()
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

main().catch(error => {
  console.error('[web-host] 启动失败：', error)
  process.exit(1)
})
