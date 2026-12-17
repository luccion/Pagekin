import type { AiNovelAPI } from '../shared/desktop-api'
import type { InterfaceLocale } from '../i18n/types'

// Browser mode adapter. Talks to the Node web host (web-host/server.ts) over
// HTTP + SSE; if no host is reachable it falls back to an in-memory mock so
// the renderer can still be previewed on its own.

const MARK = '__pagekin__'

// Vite 的 base（部署在子路径时是 '/pagekin/'，开发时是 '/'）。
const API_BASE = (import.meta.env.BASE_URL ?? '/').replace(/\/$/, '')
const apiUrl = (path: string) => `${API_BASE}${path}`

function encodeValue(value: unknown): unknown {
  if (value === undefined) return { [MARK]: 'undefined' }
  if (value instanceof Uint8Array) {
    let binary = ''
    for (const byte of value) binary += String.fromCharCode(byte)
    return { [MARK]: 'bytes', data: btoa(binary) }
  }
  if (Array.isArray(value)) return value.map(encodeValue)
  if (value instanceof Date) return { [MARK]: 'date', value: value.toISOString() }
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
      if (marker === 'bytes' || marker === 'buffer') {
        const binary = atob(String(record.data ?? ''))
        const bytes = new Uint8Array(binary.length)
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
        return bytes
      }
      if (marker === 'date') return new Date(String(record.value))
      if (marker === 'bigint') return BigInt(String(record.value))
    }
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(record)) out[key] = decodeValue(entry)
    return out
  }
  return value
}

type Listener = (...args: unknown[]) => void

interface DialogPayload {
  id: string
  request: { kind: 'open' | 'save' | 'message'; options: Record<string, unknown> }
}

function createRemoteBridge(): AiNovelAPI {
  const clientId = globalThis.crypto?.randomUUID?.() ?? `web-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const listeners = new Map<string, Set<Listener>>()

  const replyDialog = (id: string, result: Record<string, unknown>) => {
    void fetch(apiUrl('/api/dialog-reply'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, id, result }),
    }).catch(() => undefined)
  }

  const handleDialog = (payload: DialogPayload) => {
    void showDialog(payload.request, result => replyDialog(payload.id, result))
  }

  const source = new EventSource(apiUrl(`/api/events?clientId=${encodeURIComponent(clientId)}`))
  source.onmessage = event => {
    try {
      const decoded = decodeValue(JSON.parse(event.data as string)) as { channel: string; args: unknown[] }
      if (decoded.channel === '__pagekin_dialog__') {
        handleDialog(decoded.args[0] as DialogPayload)
        return
      }
      listeners.get(decoded.channel)?.forEach(listener => listener(...decoded.args))
    } catch (error) {
      console.error('[web-bridge] 无法解析服务端事件:', error)
    }
  }
  source.onerror = () => {
    console.warn('[web-bridge] 事件流中断，浏览器会自动重连')
  }

  return {
    invoke: async (channel, ...args) => {
      let response: Response
      try {
        response = await fetch(apiUrl('/api/invoke'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clientId, channel, args: encodeValue(args) }),
        })
      } catch (error) {
        console.error('[web-bridge] 请求 web host 失败：', channel, error)
        throw Object.assign(new Error('WEB_HOST_UNREACHABLE'), { cause: error })
      }
      let body: { ok: boolean; value?: unknown; error?: string }
      try {
        body = decodeValue(await response.json()) as typeof body
      } catch {
        throw new Error('WEB_HOST_UNREACHABLE')
      }
      if (!response.ok || !body.ok) {
        console.error('[web-bridge] 调用失败：', channel, body.error ?? response.status)
        throw new Error(body.error ?? `HTTP ${response.status}`)
      }
      return body.value
    },
    on: (channel, callback) => {
      const set = listeners.get(channel) ?? new Set()
      const listener = callback as Listener
      set.add(listener)
      listeners.set(channel, set)
      return () => { set.delete(listener) }
    },
    once: (channel, callback) => {
      const listener = callback as Listener
      const wrapped: Listener = (...args) => {
        listeners.get(channel)?.delete(wrapped)
        listener(...args)
      }
      const set = listeners.get(channel) ?? new Set()
      set.add(wrapped)
      listeners.set(channel, set)
    },
    send: (channel, ...args) => {
      console.info('[web-bridge] send 未实现，已忽略：', channel, args)
    },
    setZoomLevel: () => undefined,
    setZoomFactor: factor => applyZoom(factor),
    getZoomLevel: () => 0,
  }
}

function applyZoom(factor: number) {
  const style = document.documentElement.style as CSSStyleDeclaration & { zoom?: string }
  style.zoom = String(factor)
}

// --- dialogs ---------------------------------------------------------------

function showDialog(
  request: { kind: 'open' | 'save' | 'message'; options: Record<string, unknown> },
  reply: (result: Record<string, unknown>) => void,
) {
  const options = request.options ?? {}
  const host = document.createElement('dialog')
  host.style.cssText = 'padding:0;border:0;margin:0;width:100vw;height:100vh;max-width:none;max-height:none;background:rgba(0,0,0,.45);pointer-events:auto;'
  const overlay = document.createElement('div')
  overlay.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;font:14px/1.5 system-ui,sans-serif;'
  const panel = document.createElement('div')
  panel.style.cssText = 'background:#f5f1e6;color:#1f1f1f;border-radius:10px;padding:18px 20px;width:min(560px,92vw);max-height:80vh;display:flex;flex-direction:column;gap:12px;box-shadow:0 18px 48px rgba(0,0,0,.35);'
  overlay.appendChild(panel)
  host.appendChild(overlay)
  const close = (result: Record<string, unknown>) => {
    if (host.open) host.close()
    host.remove()
    reply(result)
  }
  host.addEventListener('cancel', event => { event.preventDefault(); close({ canceled: true }) })
  for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'keydown', 'keyup']) {
    host.addEventListener(type, event => event.stopPropagation())
  }
  document.body.appendChild(host)
  host.showModal()

  const title = document.createElement('h2')
  title.textContent = typeof options.title === 'string' && options.title ? options.title : '书童'
  title.style.cssText = 'margin:0;font-size:16px;font-weight:600;'
  panel.appendChild(title)

  if (request.kind === 'message') {
    const message = document.createElement('p')
    message.textContent = [options.message, options.detail].filter(value => typeof value === 'string' && value).join('\n\n')
    message.style.cssText = 'margin:0;white-space:pre-wrap;'
    panel.appendChild(message)
    const buttons = Array.isArray(options.buttons) && options.buttons.length > 0 ? options.buttons as string[] : ['确定']
    const row = document.createElement('div')
    row.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;'
    buttons.forEach((label, index) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = label
      button.style.cssText = 'padding:6px 14px;border-radius:6px;border:1px solid #b9b2a1;background:#fff;cursor:pointer;'
      button.addEventListener('click', () => close({ response: index, checkboxChecked: false }))
      row.appendChild(button)
    })
    panel.appendChild(row)
    return
  }

  if (request.kind === 'save') {
    const input = document.createElement('input')
    input.type = 'text'
    input.value = typeof options.defaultPath === 'string' ? options.defaultPath : ''
    input.style.cssText = 'width:100%;padding:8px;border-radius:6px;border:1px solid #b9b2a1;box-sizing:border-box;'
    panel.appendChild(input)
    const row = document.createElement('div')
    row.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;'
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.textContent = '取消'
    cancel.addEventListener('click', () => close({ canceled: true }))
    const confirm = document.createElement('button')
    confirm.type = 'button'
    confirm.textContent = '保存到这里'
    confirm.addEventListener('click', () => close({ canceled: false, filePath: input.value.trim() }))
    row.append(cancel, confirm)
    panel.appendChild(row)
    return
  }

  // open dialog: directory picker under the server library root
  const pathLabel = document.createElement('div')
  pathLabel.style.cssText = 'font-family:ui-monospace,monospace;font-size:12px;color:#555;word-break:break-all;'
  panel.appendChild(pathLabel)
  const list = document.createElement('div')
  list.style.cssText = 'border:1px solid #cfc8b7;border-radius:6px;background:#fffdf6;height:220px;overflow:auto;padding:4px;'
  panel.appendChild(list)
  const row = document.createElement('div')
  row.style.cssText = 'display:flex;justify-content:space-between;gap:8px;'
  panel.appendChild(row)

  let currentPath = ''
  let parent: string | null = null
  const refresh = async (target?: string) => {
    const response = await fetch(apiUrl(`/api/fs/list${target ? `?path=${encodeURIComponent(target)}` : ''}`))
    const data = await response.json() as { path?: string; parent?: string | null; entries?: Array<{ name: string; path: string }>; error?: string }
    if (!response.ok || !data.path) {
      list.textContent = data.error ?? '无法读取目录'
      return
    }
    currentPath = data.path
    parent = data.parent ?? null
    pathLabel.textContent = currentPath
    list.textContent = ''
    for (const entry of data.entries ?? []) {
      const item = document.createElement('button')
      item.type = 'button'
      item.textContent = `📁 ${entry.name}`
      item.style.cssText = 'display:block;width:100%;text-align:left;padding:6px 8px;border:0;border-radius:4px;background:transparent;cursor:pointer;'
      item.addEventListener('mouseenter', () => { item.style.background = '#ece5d2' })
      item.addEventListener('mouseleave', () => { item.style.background = 'transparent' })
      item.addEventListener('click', () => { void refresh(entry.path) })
      list.appendChild(item)
    }
    if ((data.entries ?? []).length === 0) {
      const empty = document.createElement('div')
      empty.textContent = '（没有子文件夹）'
      empty.style.cssText = 'padding:8px;color:#777;'
      list.appendChild(empty)
    }
  }

  const makeButton = (label: string, onClick: () => void, primary = false) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    button.style.cssText = `padding:6px 14px;border-radius:6px;border:1px solid ${primary ? '#2d4a6b' : '#b9b2a1'};background:${primary ? '#2d4a6b' : '#fff'};color:${primary ? '#fff' : '#1f1f1f'};cursor:pointer;`
    button.addEventListener('click', onClick)
    return button
  }
  const left = document.createElement('div')
  left.style.cssText = 'display:flex;gap:8px;'
  left.append(
    makeButton('取消', () => close({ canceled: true })),
    makeButton('上一级', () => { if (parent) void refresh(parent) }),
  )
  row.append(left, makeButton('选择当前文件夹', () => close({ canceled: false, filePaths: [currentPath] }), true))
  void refresh()
}

// --- mock fallback ---------------------------------------------------------

function interfaceLocale(): InterfaceLocale {
  const language = globalThis.navigator?.language ?? ''
  if (language.toLowerCase().startsWith('zh')) return 'zh-CN'
  if (language.toLowerCase().startsWith('ja')) return 'ja-JP'
  return 'en-US'
}

function isHostUnreachable(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.message === 'WEB_HOST_UNREACHABLE') return true
  return error.cause instanceof TypeError
}

function createMockBridge(): AiNovelAPI {
  const reportedChannels = new Set<string>()
  const config = {
    theme: 'paper',
    locale: interfaceLocale(),
    defaultModelId: null as string | null,
    defaultEmbeddingModelId: null as string | null,
    defaultRerankModelId: null as string | null,
    stageModelIds: {} as Record<string, string | null>,
    editorFontSize: 16,
    editorFontFamily: 'serif',
    autoSaveInterval: 30,
    dailyWordGoal: 0,
    autoOpenNextChapterAfterFinalize: true,
    backgroundStageNotifications: true,
    usageStats: 'off' as const,
  }
  const reply = (channel: string): unknown => {
    switch (channel) {
      case 'startup:get-state':
        return { state: 'ready', globalGeneration: 'pagekin-web-mock', appearanceRevisionFloor: 0 }
      case 'startup:appearance-ack':
      case 'startup:open-file-helper-guide':
        return true
      case 'config:get':
        return config
      case 'config:set':
        return { success: true }
      case 'llm:list-models':
      case 'project:recent-list':
        return []
      case 'llm:get-default-model':
      case 'llm:get-default-embedding-model':
      case 'llm:get-default-rerank-model':
        return null
      case 'llm:get-stage-models':
        return {}
      case 'project:get-runtime-context':
        return { activeProjectPath: null, dbReady: false }
      case 'project:smoke-open-request':
      case 'dialog:select-folder':
        return null
      default:
        if (!reportedChannels.has(channel)) {
          reportedChannels.add(channel)
          console.info('[web-bridge] 未模拟的通道，返回 { success: true }：', channel)
        }
        return { success: true }
    }
  }
  return {
    invoke: async channel => reply(channel),
    on: () => () => undefined,
    once: () => undefined,
    send: () => undefined,
    setZoomLevel: () => undefined,
    setZoomFactor: applyZoom,
    getZoomLevel: () => 0,
  }
}

export function installWebBridge(): void {
  if (typeof window === 'undefined' || window.aiNovelAPI) return
  const remote = createRemoteBridge()
  let fallback: AiNovelAPI | null = null
  let hostConfirmed = false
  const api: AiNovelAPI = {
    invoke: async (channel, ...args) => {
      if (fallback) return fallback.invoke(channel, ...args)
      try {
        const value = await remote.invoke(channel, ...args)
        hostConfirmed = true
        return value
      } catch (error) {
        if (!hostConfirmed && isHostUnreachable(error)) {
          console.warn('[web-bridge] 未发现 Web Host，改用内存模拟后端（仅界面预览）')
          fallback = createMockBridge()
          return fallback.invoke(channel, ...args)
        }
        throw error
      }
    },
    on: (channel, callback) => (fallback ?? remote).on(channel, callback),
    once: (channel, callback) => (fallback ?? remote).once(channel, callback),
    send: (channel, ...args) => (fallback ?? remote).send(channel, ...args),
    setZoomLevel: level => (fallback ?? remote).setZoomLevel(level),
    setZoomFactor: factor => applyZoom(factor),
    getZoomLevel: () => 0,
  }
  window.aiNovelAPI = api
  console.info('[web-bridge] 已安装网页桥：/api')
}
