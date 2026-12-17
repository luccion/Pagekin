import http from 'node:http'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Multi-user gateway for the web deployment.
//
// Authenticates users against the fandao.fun backend (JWT access/refresh tokens),
// gives every账号 its own Pagekin data directory, and lazily starts one Pagekin
// web-host child process per user. Static files are served from the shared dist.

const here = path.dirname(fileURLToPath(import.meta.url))

const PORT = Number(process.env.PORT ?? 5183)
const HOST = process.env.HOST ?? '127.0.0.1'
const STATIC_DIR = path.resolve(process.env.PAGEKIN_STATIC_DIR ?? path.join(here, '..', 'dist'))
const CHILD_SCRIPT = path.resolve(process.env.PAGEKIN_CHILD_SCRIPT ?? path.join(here, 'server.js'))
const USERS_DIR = path.resolve(process.env.PAGEKIN_USERS_DIR ?? path.join(STATIC_DIR, '..', 'users'))
const RENDERER_URL = process.env.PAGEKIN_RENDERER_URL ?? 'https://whiteverse.com/pagekin/'
const FANDAO_API = (process.env.FANDAO_API_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, '')
const COOKIE_NAME = process.env.PAGEKIN_COOKIE_NAME ?? 'pagekin_auth'
const COOKIE_PATH = process.env.PAGEKIN_COOKIE_PATH ?? '/pagekin'
const COOKIE_SECURE = process.env.PAGEKIN_COOKIE_INSECURE !== '1'
const COOKIE_MAX_AGE = Number(process.env.PAGEKIN_COOKIE_MAX_AGE ?? 30 * 24 * 3600)
const IDLE_MS = Number(process.env.PAGEKIN_IDLE_MS ?? 2 * 3600 * 1000)
const MAX_USERS = Number(process.env.PAGEKIN_MAX_USERS ?? 20)
const START_TIMEOUT_MS = 30_000
const SESSION_CACHE_MS = 60_000
const GRACEFUL_KILL_MS = 5_000
// Unix domain sockets isolate users cleanly on Linux; Windows dev falls back to loopback ports.
const USE_UNIX_SOCKET = process.platform !== 'win32'

fs.mkdirSync(USERS_DIR, { recursive: true })

function gatewaySecret(): string {
  if (process.env.PAGEKIN_GATEWAY_SECRET) return process.env.PAGEKIN_GATEWAY_SECRET
  const file = path.join(USERS_DIR, '.gateway-secret')
  try {
    const existing = fs.readFileSync(file, 'utf8').trim()
    if (existing.length >= 32) return existing
  } catch { /* create below */ }
  const created = crypto.randomBytes(48).toString('base64url')
  fs.writeFileSync(file, created, { mode: 0o600 })
  return created
}

const SECRET = gatewaySecret()

// --- fandao backend client -------------------------------------------------

interface FandaoUser {
  uid: number | string
  username: string
  nickname?: string
}

interface FandaoTokens {
  accessToken: string
  refreshToken: string
}

interface AuthSession extends FandaoTokens {
  uid: string
  username: string
}

class UpstreamError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

async function fandaoRequest(method: string, endpoint: string, options: { body?: unknown; token?: string } = {}): Promise<unknown> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  if (options.token) headers.Authorization = `Bearer ${options.token}`
  let response: Response
  try {
    response = await fetch(`${FANDAO_API}${endpoint}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    throw new UpstreamError(`FANDAO_UNREACHABLE:${error instanceof Error ? error.message : String(error)}`, 502)
  }
  const text = await response.text()
  let payload: unknown = null
  try { payload = text ? JSON.parse(text) : null } catch { /* keep raw */ }
  if (!response.ok) {
    const message = payload && typeof payload === 'object'
      ? String((payload as Record<string, unknown>).message ?? (payload as Record<string, unknown>).error ?? response.status)
      : String(response.status)
    throw new UpstreamError(message, response.status)
  }
  // fandao 的成功响应统一包在 { code, message, data } 里。
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && typeof (payload as Record<string, unknown>).code === 'number' && 'data' in (payload as Record<string, unknown>)) {
    return (payload as Record<string, unknown>).data
  }
  return payload
}

function userIdOf(user: FandaoUser): string {
  return String(user.uid)
}

async function fandaoLogin(identity: string, password: string): Promise<{ user: FandaoUser } & FandaoTokens> {
  const payload = await fandaoRequest('POST', '/auth/login', { body: { identity, password } }) as {
    user?: FandaoUser; accessToken?: string; refreshToken?: string
  }
  if (!payload?.user || !payload.accessToken || !payload.refreshToken) throw new UpstreamError('invalid_login_response', 502)
  return { user: payload.user, accessToken: payload.accessToken, refreshToken: payload.refreshToken }
}

async function fandaoRefresh(refreshToken: string): Promise<FandaoTokens> {
  const payload = await fandaoRequest('POST', '/auth/refresh', { body: { refreshToken } }) as Partial<FandaoTokens>
  if (!payload?.accessToken || !payload?.refreshToken) throw new UpstreamError('invalid_refresh_response', 502)
  return { accessToken: payload.accessToken, refreshToken: payload.refreshToken }
}

async function fandaoMe(accessToken: string): Promise<FandaoUser | null> {
  const payload = await fandaoRequest('GET', '/users/me', { token: accessToken }) as FandaoUser | null
  return payload && payload.uid !== undefined && typeof payload.username === 'string' ? payload : null
}

async function fandaoLogout(refreshToken: string): Promise<void> {
  try {
    await fandaoRequest('POST', '/auth/logout', { body: { refreshToken } })
  } catch { /* best effort */ }
}

// --- session cookie --------------------------------------------------------

interface CookiePayload {
  uid: string
  at: string
  rt: string
}

function sign(value: string): string {
  return crypto.createHmac('sha256', SECRET).update(value).digest('base64url')
}

function encodeCookie(payload: CookiePayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${encoded}.${sign(encoded)}`
}

function decodeCookie(raw: string | undefined): CookiePayload | null {
  if (!raw) return null
  const dot = raw.lastIndexOf('.')
  if (dot <= 0) return null
  const encoded = raw.slice(0, dot)
  const signature = raw.slice(dot + 1)
  const expected = sign(encoded)
  const a = Buffer.from(signature)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<CookiePayload>
    if (typeof parsed.uid !== 'string' || typeof parsed.at !== 'string' || typeof parsed.rt !== 'string') return null
    return { uid: parsed.uid, at: parsed.at, rt: parsed.rt }
  } catch {
    return null
  }
}

function cookieHeader(value: string, maxAge: number): string {
  return `${COOKIE_NAME}=${value}; Path=${COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${COOKIE_SECURE ? '; Secure' : ''}`
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const key = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (key) out[key] = decodeURIComponent(value)
  }
  return out
}

// --- session verification --------------------------------------------------

interface VerifiedSession {
  uid: string
  username: string
  setCookie?: string
}

interface SessionCacheEntry {
  uid: string
  username: string
  expiresAt: number
}

const sessionCache = new Map<string, SessionCacheEntry>()
const refreshes = new Map<string, Promise<CookiePayload | null>>()

async function refreshSession(payload: CookiePayload): Promise<CookiePayload | null> {
  const pending = refreshes.get(payload.uid)
  if (pending) {
    const result = await pending
    return result && result.rt === payload.rt ? result : result
  }
  const task = (async () => {
    try {
      const tokens = await fandaoRefresh(payload.rt)
      return { uid: payload.uid, at: tokens.accessToken, rt: tokens.refreshToken }
    } catch {
      return null
    } finally {
      refreshes.delete(payload.uid)
    }
  })()
  refreshes.set(payload.uid, task)
  return task
}

async function verifySession(req: http.IncomingMessage): Promise<VerifiedSession | null> {
  const payload = decodeCookie(parseCookies(req.headers.cookie)[COOKIE_NAME])
  if (!payload) return null
  const cached = sessionCache.get(payload.at)
  if (cached && cached.expiresAt > Date.now()) return { uid: cached.uid, username: cached.username }

  let current = payload
  let cookieSet: string | undefined
  let user: FandaoUser | null = null
  try {
    user = await fandaoMe(current.at)
  } catch (error) {
    if (!(error instanceof UpstreamError) || (error.status !== 401 && error.status !== 403)) throw error
  }
  if (!user) {
    const refreshed = await refreshSession(current)
    if (!refreshed) return null
    current = refreshed
    try {
      user = await fandaoMe(current.at)
    } catch {
      return null
    }
    if (!user) return null
    cookieSet = cookieHeader(encodeCookie(current), COOKIE_MAX_AGE)
  }
  const uid = userIdOf(user)
  if (uid !== current.uid) return null
  if (cookieSet === undefined && current !== payload && current.rt !== payload.rt) {
    cookieSet = cookieHeader(encodeCookie(current), COOKIE_MAX_AGE)
  }
  sessionCache.set(current.at, { uid, username: user.username, expiresAt: Date.now() + SESSION_CACHE_MS })
  return { uid, username: user.username, setCookie: cookieSet }
}

// --- per-user Pagekin processes --------------------------------------------

interface UserProcess {
  uid: string
  child: ChildProcess
  socket: string | null
  port: number | null
  lastUsed: number
  inFlight: number
  ready: boolean
  starting: Promise<UserProcess>
}

const processes = new Map<string, UserProcess>()

function userKey(uid: string): string {
  return uid.replace(/[^\w-]/g, '_')
}

function userDir(uid: string): string {
  const dir = path.join(USERS_DIR, userKey(uid))
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function userSocket(uid: string): string {
  return path.join('/tmp', `pagekin-user-${userKey(uid)}.sock`)
}

function socketRequest(entry: UserProcess, pathname: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const options: http.RequestOptions = entry.socket
      ? { socketPath: entry.socket, path: pathname, method: 'GET', timeout: 5000 }
      : { host: '127.0.0.1', port: entry.port ?? 0, path: pathname, method: 'GET', timeout: 5000 }
    const request = http.request(options, response => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(chunk as Buffer))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    request.on('timeout', () => request.destroy(new Error('timeout')))
    request.on('error', reject)
    request.end()
  })
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close(() => port ? resolve(port) : reject(new Error('no free port')))
    })
  })
}

async function waitForChild(entry: UserProcess): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS
  let lastError = ''
  while (Date.now() < deadline) {
    if (entry.child.exitCode !== null || entry.child.killed) throw new Error(`Pagekin child exited early: ${lastError}`)
    try {
      const response = await socketRequest(entry, '/api/health')
      if (response.status === 200 && response.body.includes('"ok":true')) { entry.ready = true; return }
      lastError = `health ${response.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  throw new Error(`Pagekin child not ready: ${lastError}`)
}

function spawnUserProcess(uid: string, starting: Promise<UserProcess>, port: number | null): UserProcess {
  const dir = userDir(uid)
  const socket = USE_UNIX_SOCKET ? userSocket(uid) : null
  if (socket) try { fs.rmSync(socket, { force: true }) } catch { /* ignore */ }
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? dir,
    LANG: process.env.LANG ?? 'C.UTF-8',
    NODE_ENV: 'production',
    PAGEKIN_DATA_DIR: dir,
    PAGEKIN_LIBRARY_ROOT: path.join(dir, 'books'),
    PAGEKIN_STATIC_DIR: STATIC_DIR,
    PAGEKIN_RENDERER_URL: RENDERER_URL,
    ...(process.env.PAGEKIN_VERSION ? { PAGEKIN_VERSION: process.env.PAGEKIN_VERSION } : {}),
  }
  if (socket) env.PAGEKIN_SOCKET = socket
  if (port) { env.HOST = '127.0.0.1'; env.PORT = String(port) }
  const child = spawn(process.execPath, [CHILD_SCRIPT], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const entry: UserProcess = { uid, child, socket, port, lastUsed: Date.now(), inFlight: 0, ready: false, starting }
  const prefix = (line: string) => console.info(`[pagekin:${uid}] ${line}`)
  child.stdout?.setEncoding('utf8').on('data', chunk => { for (const line of String(chunk).split(/\r?\n/)) if (line) prefix(line) })
  child.stderr?.setEncoding('utf8').on('data', chunk => { for (const line of String(chunk).split(/\r?\n/)) if (line) console.error(`[pagekin:${uid}] ${line}`) })
  child.on('exit', code => {
    console.warn(`[pagekin:${uid}] child exited (${code})`)
    if (processes.get(uid) === entry) processes.delete(uid)
    try { fs.rmSync(socket, { force: true }) } catch { /* ignore */ }
  })
  processes.set(uid, entry)
  return entry
}

async function ensureUserProcess(uid: string): Promise<UserProcess> {
  const existing = processes.get(uid)
  if (existing) {
    if (existing.ready && existing.child.exitCode === null) {
      existing.lastUsed = Date.now()
      return existing
    }
    await existing.starting.catch(() => undefined)
    const retried = processes.get(uid)
    if (retried?.ready && retried.child.exitCode === null) {
      retried.lastUsed = Date.now()
      return retried
    }
  }
  let resolveEntry!: (entry: UserProcess) => void
  const starting = new Promise<UserProcess>(resolve => { resolveEntry = resolve })
  const port = USE_UNIX_SOCKET ? null : await freePort()
  const entry = spawnUserProcess(uid, starting, port)
  try {
    await waitForChild(entry)
  } catch (error) {
    try { entry.child.kill('SIGKILL') } catch { /* ignore */ }
    processes.delete(uid)
    resolveEntry(entry)
    throw error
  }
  resolveEntry(entry)
  return entry
}

function stopUserProcess(entry: UserProcess, signal: NodeJS.Signals = 'SIGTERM') {
  try { entry.child.kill(signal) } catch { /* ignore */ }
  setTimeout(() => { if (entry.child.exitCode === null) { try { entry.child.kill('SIGKILL') } catch { /* ignore */ } } }, GRACEFUL_KILL_MS).unref()
}

const reaper = setInterval(() => {
  const now = Date.now()
  for (const [uid, entry] of processes) {
    if (entry.inFlight > 0) continue
    if (now - entry.lastUsed < IDLE_MS && processes.size <= MAX_USERS) continue
    if (processes.size > MAX_USERS || now - entry.lastUsed >= IDLE_MS) {
      console.info(`[pagekin-gateway] stopping idle user process ${uid}`)
      stopUserProcess(entry)
      processes.delete(uid)
    }
  }
}, 60_000)
reaper.unref()

// --- HTTP helpers ----------------------------------------------------------

function readBody(req: http.IncomingMessage, limit = 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) { reject(new Error('REQUEST_BODY_TOO_LARGE')); req.destroy(); return }
      chunks.push(chunk as Buffer)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJson<T>(req: http.IncomingMessage, limit?: number): Promise<T> {
  const body = await readBody(req, limit)
  if (body.length === 0) return {} as T
  return JSON.parse(body.toString('utf8')) as T
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown, headers: Record<string, string | string[]> = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', ...headers })
  res.end(body)
}

function appendHeader(res: http.ServerResponse, name: string, value: string) {
  const existing = res.getHeader(name)
  if (!existing) { res.setHeader(name, value); return }
  res.setHeader(name, Array.isArray(existing) ? [...existing, value] : [String(existing), value])
}

// --- static files ----------------------------------------------------------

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

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false
  let decoded: string
  try { decoded = decodeURIComponent(pathname) } catch { return false }
  let target = path.resolve(STATIC_DIR, `.${decoded}`)
  const relative = path.relative(STATIC_DIR, target)
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false
  try {
    if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) target = path.join(STATIC_DIR, 'index.html')
    if (!fs.existsSync(target)) return false
    const stat = fs.statSync(target)
    const isIndex = target.endsWith('index.html')
    const isHashed = /[\\/]assets[\\/]/.test(target)
    res.writeHead(200, {
      'Content-Type': CONTENT_TYPES[path.extname(target).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': isIndex ? 'no-cache' : isHashed ? 'public, max-age=31536000, immutable' : 'public, max-age=86400',
    })
    if (req.method === 'HEAD') { res.end(); return true }
    fs.createReadStream(target).pipe(res)
    return true
  } catch {
    return false
  }
}

// --- request routing -------------------------------------------------------

function proxyToUser(req: http.IncomingMessage, res: http.ServerResponse, entry: UserProcess) {
  entry.lastUsed = Date.now()
  entry.inFlight += 1
  let settled = false
  const done = () => { if (!settled) { settled = true; entry.inFlight = Math.max(0, entry.inFlight - 1); entry.lastUsed = Date.now() } }
  res.on('close', done)
  res.on('finish', done)

  const headers: http.OutgoingHttpHeaders = { ...req.headers }
  delete headers.cookie
  delete headers.authorization
  delete headers.host
  headers.host = '127.0.0.1'

  const upstream = http.request({
    ...(entry.socket ? { socketPath: entry.socket } : { host: '127.0.0.1', port: entry.port ?? 0 }),
    path: req.url ?? '/',
    method: req.method ?? 'GET',
    headers,
  }, upstreamResponse => {
    res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
    upstreamResponse.pipe(res)
  })
  upstream.on('error', error => {
    done()
    if (!res.headersSent) sendJson(res, 502, { ok: false, error: `PAGEKIN_UPSTREAM_ERROR:${error.message}` })
    else res.end()
  })
  upstream.setTimeout(0)
  req.on('aborted', () => upstream.destroy())
  req.pipe(upstream)
}

async function handleAuthRoute(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
  if (pathname === '/api/auth/session' && req.method === 'GET') {
    const session = await verifySession(req)
    if (!session) { sendJson(res, 401, { ok: false, error: 'unauthenticated' }); return }
    if (session.setCookie) appendHeader(res, 'Set-Cookie', session.setCookie)
    sendJson(res, 200, { ok: true, user: { uid: session.uid, username: session.username } })
    return
  }
  if (pathname === '/api/auth/login' && req.method === 'POST') {
    let input: { identity?: unknown; password?: unknown }
    try { input = await readJson(req, 64 * 1024) } catch { sendJson(res, 400, { ok: false, error: 'invalid_json' }); return }
    const identity = typeof input.identity === 'string' ? input.identity.trim() : ''
    const password = typeof input.password === 'string' ? input.password : ''
    if (!identity || !password) { sendJson(res, 400, { ok: false, error: 'identity_and_password_required' }); return }
    try {
      const result = await fandaoLogin(identity, password)
      const uid = userIdOf(result.user)
      const cookie = encodeCookie({ uid, at: result.accessToken, rt: result.refreshToken })
      sessionCache.set(result.accessToken, { uid, username: result.user.username, expiresAt: Date.now() + SESSION_CACHE_MS })
      sendJson(res, 200, { ok: true, user: { uid, username: result.user.username, nickname: result.user.nickname } }, { 'Set-Cookie': cookieHeader(cookie, COOKIE_MAX_AGE) })
    } catch (error) {
      const status = error instanceof UpstreamError ? error.status : 500
      const message = error instanceof Error ? error.message : String(error)
      sendJson(res, status === 401 || status === 403 ? status : 502, { ok: false, error: message })
    }
    return
  }
  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    const payload = decodeCookie(parseCookies(req.headers.cookie)[COOKIE_NAME])
    if (payload) {
      sessionCache.delete(payload.at)
      await fandaoLogout(payload.rt)
    }
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookieHeader('', 0) })
    return
  }
  sendJson(res, 404, { ok: false, error: 'NOT_FOUND' })
}

const server = http.createServer((req, res) => {
  void (async () => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const pathname = url.pathname

      if (pathname === '/api/health' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, ready: true, users: processes.size })
        return
      }
      if (pathname.startsWith('/api/auth/')) {
        await handleAuthRoute(req, res, pathname)
        return
      }
      if (pathname.startsWith('/api/')) {
        const session = await verifySession(req)
        if (!session) { sendJson(res, 401, { ok: false, error: 'unauthenticated' }); return }
        if (session.setCookie) appendHeader(res, 'Set-Cookie', session.setCookie)
        let entry: UserProcess
        try {
          entry = await ensureUserProcess(session.uid)
        } catch (error) {
          console.error('[pagekin-gateway] failed to start user process:', error)
          sendJson(res, 503, { ok: false, error: 'PAGEKIN_USER_PROCESS_UNAVAILABLE' })
          return
        }
        proxyToUser(req, res, entry)
        return
      }
      if (!serveStatic(req, res, pathname)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Not found')
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error('[pagekin-gateway] request failed:', error)
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: message })
      else res.end()
    }
  })()
})

server.listen(PORT, HOST, () => {
  console.info(`[pagekin-gateway] listening on http://${HOST}:${PORT} (static: ${STATIC_DIR}, users: ${USERS_DIR}, fandao: ${FANDAO_API})`)
})

function shutdown() {
  clearInterval(reaper)
  server.close(() => {
    for (const entry of processes.values()) stopUserProcess(entry)
    process.exit(0)
  })
  setTimeout(() => process.exit(0), 3000).unref()
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
