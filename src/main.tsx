import { installMainGenerationTransport } from './services/generation/generation-runtime'
import { mainGenerationTransport } from './services/generation/main-generation-transport'
import { installWebBridge } from './dev/web-bridge'
import { ensureWebAuth } from './dev/web-auth'
import React from 'react'
import ReactDOM from 'react-dom/client'
import RendererStartup from './components/startup/RendererStartup'
import './styles/paper-ink/index.css'
import './index.css'
import './components/stage/stage.css'


async function bootstrap() {
  if (__PAGEKIN_WEB__) {
    await ensureWebAuth()
    installWebBridge()
  }

  installMainGenerationTransport(mainGenerationTransport)

  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <RendererStartup />
    </React.StrictMode>,
  )
}

void bootstrap()
