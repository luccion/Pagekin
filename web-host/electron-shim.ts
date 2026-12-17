import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Minimal Electron replacement for the Node web host. Only the pieces the
// main-process controllers actually touch are implemented.

export interface DialogRequest {
  kind: 'open' | 'save' | 'message'
  options: Record<string, unknown>
}

export interface WebClientHandle {
  clientId: string
  sender: FakeWebContents
  window: BrowserWindow
  requestDialog(request: DialogRequest): Promise<Record<string, unknown>>
  close(): void
}

const clientsByClientId = new Map<string, WebClientHandle>()
let nextSenderId = 1
let rendererUrl = 'http://127.0.0.1:5182/'

export const currentClientStorage = new AsyncLocalStorage<WebClientHandle>()

function dataDir(): string {
  return path.resolve(process.env.PAGEKIN_DATA_DIR ?? path.join(os.homedir(), '.pagekin'))
}

function resolveAppPath(name: string): string {
  switch (name) {
    case 'userData':
      return path.resolve(process.env.PAGEKIN_USER_DATA ?? path.join(resolveAppPath('appData'), 'ai-novel-writer'))
    case 'appData':
      return path.resolve(process.env.PAGEKIN_APP_DATA ?? dataDir())
    case 'home':
      return os.homedir()
    case 'temp':
      return os.tmpdir()
    case 'logs':
      return path.join(resolveAppPath('userData'), 'logs')
    default:
      return path.join(resolveAppPath('userData'), name)
  }
}

function readVersion(): string {
  if (process.env.PAGEKIN_VERSION) return process.env.PAGEKIN_VERSION
  for (const candidate of [path.resolve(process.cwd(), 'package.json'), path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'package.json')]) {
    try {
      const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { version?: unknown }
      if (typeof pkg.version === 'string') return pkg.version
    } catch { /* try next */ }
  }
  return '0.0.0'
}

class AppShim extends EventEmitter {
  name = 'Pagekin Web'
  isPackaged = false
  commandLine = {
    appendSwitch: (_name: string, _value?: string) => undefined,
    getSwitchValue: (_name: string) => '',
    hasSwitch: (_name: string) => false,
  }

  getPath(name: string): string { return resolveAppPath(name) }
  setPath(name: string, value: string): void { process.env[`PAGEKIN_${name.toUpperCase()}`] = value }
  getLocale(): string {
    const lang = process.env.PAGEKIN_LOCALE ?? process.env.LANG ?? ''
    if (lang.toLowerCase().startsWith('zh')) return 'zh-CN'
    if (lang.toLowerCase().startsWith('ja')) return 'ja-JP'
    return 'en-US'
  }
  getVersion(): string { return readVersion() }
  setAppUserModelId(_id: string): void {}
  requestSingleInstanceLock(): boolean { return true }
  whenReady(): Promise<void> { return Promise.resolve() }
  quit(): void {
    const event = { prevented: false, preventDefault() { this.prevented = true } }
    this.emit('will-quit', event)
    this.emit('before-quit', event)
  }
  exit(_code?: number): void { this.quit() }
}

export const app = new AppShim()

export interface FakeWebContents {
  id: number
  mainFrame: { url: string }
  send(channel: string, ...args: unknown[]): void
  isDestroyed(): boolean
  isCrashed(): boolean
  isLoadingMainFrame(): boolean
  once(event: string, listener: (...args: unknown[]) => void): FakeWebContents
  on(event: string, listener: (...args: unknown[]) => void): FakeWebContents
  off(event: string, listener: (...args: unknown[]) => void): FakeWebContents
  __window: BrowserWindow | null
}

class WebContentsShim extends EventEmitter implements FakeWebContents {
  id: number
  mainFrame: { url: string }
  __window: BrowserWindow | null = null
  private destroyed = false
  private readonly sendImpl: (channel: string, args: unknown[]) => void

  constructor(id: number, url: string, send: (channel: string, args: unknown[]) => void) {
    super()
    this.id = id
    this.mainFrame = { url }
    this.sendImpl = send
  }

  send(channel: string, ...args: unknown[]): void {
    if (this.destroyed) return
    this.sendImpl(channel, args)
  }
  isDestroyed(): boolean { return this.destroyed }
  isCrashed(): boolean { return false }
  isLoadingMainFrame(): boolean { return false }
  markDestroyed(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('destroyed')
  }
}

export class BrowserWindow extends EventEmitter {
  id: number
  webContents: FakeWebContents
  private closed = false

  constructor(webContents: FakeWebContents) {
    super()
    this.id = webContents.id
    this.webContents = webContents
  }

  static getAllWindows(): BrowserWindow[] {
    return [...clientsByClientId.values()].filter(client => !client.sender.isDestroyed()).map(client => client.window)
  }
  static fromWebContents(webContents: unknown): BrowserWindow | null {
    return (webContents as FakeWebContents | null | undefined)?.__window ?? null
  }
  static getFocusedWindow(): BrowserWindow | null {
    return BrowserWindow.getAllWindows()[0] ?? null
  }

  isDestroyed(): boolean { return this.closed || this.webContents.isDestroyed() }
  isFocused(): boolean { return true }
  isMinimized(): boolean { return false }
  isMaximized(): boolean { return false }
  minimize(): void {}
  maximize(): void {}
  unmaximize(): void {}
  close(): void { this.closed = true; this.emit('closed') }
  loadURL(_url: string): Promise<void> { return Promise.resolve() }
  loadFile(_file: string): Promise<void> { return Promise.resolve() }
  setMenuBarVisibility(_visible: boolean): void {}
}

export function setRendererUrl(url: string): void {
  rendererUrl = url
}

export function createWebClient(
  clientId: string,
  send: (channel: string, args: unknown[]) => void,
  requestDialog: (request: DialogRequest) => Promise<Record<string, unknown>>,
): WebClientHandle {
  const existing = clientsByClientId.get(clientId)
  if (existing && !existing.sender.isDestroyed()) return existing
  const sender = new WebContentsShim(nextSenderId++, rendererUrl, send)
  const window = new BrowserWindow(sender)
  sender.__window = window
  const handle: WebClientHandle = {
    clientId,
    sender: sender as unknown as FakeWebContents,
    window,
    requestDialog,
    close: () => sender.markDestroyed(),
  }
  clientsByClientId.set(clientId, handle)
  return handle
}

export function getWebClient(clientId: string): WebClientHandle | undefined {
  return clientsByClientId.get(clientId)
}

export function removeWebClient(clientId: string): void {
  const client = clientsByClientId.get(clientId)
  if (!client) return
  client.close()
  clientsByClientId.delete(clientId)
}

const handlers = new Map<string, (event: unknown, ...args: any[]) => unknown>()

export const ipcMain = {
  handle(channel: string, listener: (event: unknown, ...args: any[]) => unknown): void {
    handlers.set(channel, listener)
  },
  handleOnce(channel: string, listener: (event: unknown, ...args: any[]) => unknown): void {
    handlers.set(channel, listener)
  },
  removeHandler(channel: string): void { handlers.delete(channel) },
  removeAllListeners(): void { handlers.clear() },
  on(): typeof ipcMain { return ipcMain },
  once(): typeof ipcMain { return ipcMain },
  off(): typeof ipcMain { return ipcMain },
  getHandler(channel: string) { return handlers.get(channel) },
  hasHandler(channel: string) { return handlers.has(channel) },
}

const safeStorageKeyId = 'pagekin-safe-storage.key'
let cachedKey: Buffer | null = null

function safeStorageKey(): Buffer {
  if (cachedKey) return cachedKey
  const keyPath = path.join(resolveAppPath('userData'), safeStorageKeyId)
  fs.mkdirSync(path.dirname(keyPath), { recursive: true })
  try {
    const existing = fs.readFileSync(keyPath)
    if (existing.length === 32) {
      cachedKey = existing
      return existing
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const created = randomBytes(32)
  fs.writeFileSync(keyPath, created, { mode: 0o600 })
  cachedKey = created
  return created
}

export const safeStorage = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'web-aes-gcm',
  encryptString(plainText: string): Buffer {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', safeStorageKey(), iv)
    const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return Buffer.concat([Buffer.from('v1'), iv, tag, encrypted])
  },
  decryptString(encrypted: Buffer): string {
    if (encrypted.subarray(0, 2).toString() !== 'v1') throw new Error('SAFE_STORAGE_FORMAT_INVALID')
    const iv = encrypted.subarray(2, 14)
    const tag = encrypted.subarray(14, 30)
    const data = encrypted.subarray(30)
    const decipher = createDecipheriv('aes-256-gcm', safeStorageKey(), iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  },
}

export const nativeImage = {
  createFromBuffer(_buffer: Buffer) {
    const image = {
      isEmpty: () => true,
      getSize: () => ({ width: 0, height: 0 }),
      resize: () => image,
      toPNG: () => Buffer.alloc(0),
      toJPEG: () => Buffer.alloc(0),
    }
    return image
  },
}

export class Notification extends EventEmitter {
  static isSupported(): boolean { return false }
  static handleActivation(_callback: () => void): void {}
  constructor(_options: { title: string; body: string }) { super() }
  show(): void {}
}

export const shell = {
  async openExternal(url: string): Promise<void> {
    console.info('[web-host] 请求在外部浏览器打开（已忽略）：', url)
  },
}

export const dialog = {
  async showOpenDialog(options: Record<string, unknown>): Promise<{ canceled: boolean; filePaths: string[] }> {
    const client = currentClientStorage.getStore()
    if (!client) return { canceled: true, filePaths: [] }
    const result = await client.requestDialog({ kind: 'open', options })
    return {
      canceled: result.canceled !== false,
      filePaths: Array.isArray(result.filePaths) ? result.filePaths as string[] : [],
    }
  },
  async showSaveDialog(options: Record<string, unknown>): Promise<{ canceled: boolean; filePath?: string }> {
    const client = currentClientStorage.getStore()
    if (!client) return { canceled: true }
    const result = await client.requestDialog({ kind: 'save', options })
    return {
      canceled: result.canceled !== false,
      ...(typeof result.filePath === 'string' ? { filePath: result.filePath } : {}),
    }
  },
  async showMessageBox(options: Record<string, unknown>): Promise<{ response: number; checkboxChecked: boolean }> {
    const client = currentClientStorage.getStore()
    if (!client) return { response: 0, checkboxChecked: false }
    const result = await client.requestDialog({ kind: 'message', options })
    return {
      response: typeof result.response === 'number' ? result.response : 0,
      checkboxChecked: result.checkboxChecked === true,
    }
  },
  showErrorBox(title: string, content: string): void {
    console.error(`[web-host] ${title}: ${content}`)
  },
}

export const Menu = { setApplicationMenu: (_menu: unknown) => undefined, buildFromTemplate: (template: unknown) => template }

export default {
  app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, safeStorage, shell,
}
