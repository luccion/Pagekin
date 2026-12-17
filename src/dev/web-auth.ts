// 网页版登录闸：部署在 whiteverse.com 时用 fandao.fun 账号登录，
// 网关按账号分配独立的数据目录（一户一档）。

const API_BASE = (import.meta.env.BASE_URL ?? '/').replace(/\/$/, '')
const apiUrl = (path: string) => `${API_BASE}${path}`

export interface WebAuthUser {
  uid: string
  username: string
  nickname?: string
}

let currentUser: WebAuthUser | null = null

export function isWebDeployment(): boolean {
  return typeof __PAGEKIN_WEB__ !== 'undefined' && __PAGEKIN_WEB__
}

export function webAuthUser(): WebAuthUser | null {
  return currentUser
}

function copy() {
  const language = (globalThis.navigator?.language ?? '').toLowerCase()
  if (language.startsWith('ja')) {
    return {
      title: '書童 · ログイン',
      subtitle: 'fandao.fun アカウントでログインすると、アカウント専用の作業部屋が用意されます。',
      identity: 'ユーザー名またはメールアドレス',
      password: 'パスワード',
      submit: 'ログイン',
      submitting: 'ログイン中…',
      required: 'ユーザー名とパスワードを入力してください',
      invalid: 'ユーザー名またはパスワードが正しくありません',
      banned: 'このアカウントは停止されています',
      network: 'サーバーに接続できません。しばらくしてからお試しください',
    }
  }
  if (language.startsWith('zh')) {
    return {
      title: '书童 · 登录',
      subtitle: '使用 fandao.fun（饭岛）账号登录，登录后会为你准备专属的作品数据目录。',
      identity: '用户名或邮箱',
      password: '密码',
      submit: '登录',
      submitting: '登录中…',
      required: '请填写用户名和密码',
      invalid: '用户名或密码不正确',
      banned: '这个账号已被封禁',
      network: '无法连接服务器，请稍后再试',
    }
  }
  return {
    title: 'Pagekin · Sign in',
    subtitle: 'Sign in with your fandao.fun account to open your own private workspace.',
    identity: 'Username or email',
    password: 'Password',
    submit: 'Sign in',
    submitting: 'Signing in…',
    required: 'Enter your username and password',
    invalid: 'Incorrect username or password',
    banned: 'This account is banned',
    network: 'Cannot reach the server. Please try again later.',
  }
}

function showLogin(): Promise<void> {
  const t = copy()
  return new Promise(resolve => {
    const host = document.createElement('div')
    host.id = 'pagekin-web-auth'
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;background:#f7f3e8;color:#17171a;font-family:"Noto Sans SC","Microsoft YaHei UI","PingFang SC",system-ui,sans-serif;'

    const card = document.createElement('form')
    card.style.cssText = 'width:min(380px,100%);display:flex;flex-direction:column;gap:14px;padding:28px;border-radius:16px;background:#fffefb;box-shadow:0 18px 48px rgba(23,23,26,.16),0 0 0 1px rgba(23,23,26,.08);'

    const mark = document.createElement('div')
    mark.textContent = '书童'
    mark.style.cssText = 'font-size:13px;letter-spacing:.32em;color:#b5402c;font-weight:600;'
    card.appendChild(mark)

    const title = document.createElement('h1')
    title.textContent = t.title
    title.style.cssText = 'margin:0;font-size:24px;line-height:1.3;font-weight:600;letter-spacing:.02em;'
    card.appendChild(title)

    const subtitle = document.createElement('p')
    subtitle.textContent = t.subtitle
    subtitle.style.cssText = 'margin:0 0 4px;font-size:13px;line-height:1.6;color:#6b6b73;'
    card.appendChild(subtitle)

    const inputStyle = 'width:100%;height:40px;padding:0 12px;border-radius:10px;border:1px solid rgba(23,23,26,.18);background:#fff;color:#17171a;font:inherit;font-size:14px;outline:none;box-sizing:border-box;'
    const identity = document.createElement('input')
    identity.type = 'text'
    identity.name = 'identity'
    identity.autocomplete = 'username'
    identity.placeholder = t.identity
    identity.style.cssText = inputStyle
    card.appendChild(identity)

    const password = document.createElement('input')
    password.type = 'password'
    password.name = 'password'
    password.autocomplete = 'current-password'
    password.placeholder = t.password
    password.style.cssText = inputStyle
    card.appendChild(password)

    const error = document.createElement('p')
    error.setAttribute('role', 'alert')
    error.style.cssText = 'margin:0;min-height:18px;font-size:12.5px;line-height:1.5;color:#b3261e;'
    card.appendChild(error)

    const submit = document.createElement('button')
    submit.type = 'submit'
    submit.textContent = t.submit
    submit.style.cssText = 'height:40px;border:0;border-radius:10px;background:#17171a;color:#fffefb;font:600 14px/1 "Noto Sans SC",sans-serif;cursor:pointer;'
    card.appendChild(submit)

    const footer = document.createElement('div')
    footer.textContent = 'fandao.fun'
    footer.style.cssText = 'align-self:center;font-size:11.5px;letter-spacing:.12em;color:#a1a1a8;'
    card.appendChild(footer)

    host.appendChild(card)
    document.body.appendChild(host)
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'keydown', 'keyup']) {
      host.addEventListener(type, event => event.stopPropagation())
    }
    identity.focus()

    let busy = false
    card.addEventListener('submit', event => {
      event.preventDefault()
      if (busy) return
      const id = identity.value.trim()
      const pw = password.value
      if (!id || !pw) { error.textContent = t.required; return }
      busy = true
      error.textContent = ''
      submit.textContent = t.submitting
      submit.disabled = true
      void fetch(apiUrl('/api/auth/login'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ identity: id, password: pw }),
      }).then(async response => {
        const body = await response.json().catch(() => null) as { ok?: boolean; error?: string; user?: WebAuthUser } | null
        if (response.ok && body?.ok && body.user) {
          currentUser = body.user
          host.remove()
          resolve()
          return
        }
        const code = body?.error ?? `HTTP ${response.status}`
        error.textContent = /banned/.test(code) ? t.banned
          : response.status === 401 || response.status === 403 || /credential/i.test(code) ? t.invalid
          : code
      }).catch(() => {
        error.textContent = t.network
      }).finally(() => {
        busy = false
        submit.textContent = t.submit
        submit.disabled = false
      })
    })
  })
}

export async function ensureWebAuth(): Promise<void> {
  try {
    const response = await fetch(apiUrl('/api/auth/session'), { credentials: 'same-origin', cache: 'no-store' })
    if (response.ok) {
      const body = await response.json() as { ok?: boolean; user?: WebAuthUser }
      if (body?.ok && body.user) { currentUser = body.user; return }
    }
    if (response.status !== 401) {
      console.warn('[web-auth] 会话检查失败：HTTP', response.status)
    }
  } catch (error) {
    console.warn('[web-auth] 无法检查登录状态', error)
  }
  await showLogin()
}

export async function webLogout(): Promise<void> {
  try {
    await fetch(apiUrl('/api/auth/logout'), { method: 'POST', credentials: 'same-origin' })
  } catch { /* reload anyway */ }
  currentUser = null
  location.reload()
}
