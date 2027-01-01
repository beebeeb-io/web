// The app entry point: mounts the provider tree and router.
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { initTelemetry } from '@beebeeb/shared'
import { App, fetchFirstPage } from './app'
import { getApiUrl } from '@beebeeb/shared'
import { initCrypto } from './lib/crypto'
import { installDeviceRevokedWatch } from './lib/device-revoked'
import { removeStoredWrapKeys } from './lib/passkey-vault'
import { installRateLimitBackoff } from './lib/rate-limit-backoff'
import { isVaultFreePath } from './lib/vault-free-paths'
import { FEATURE_ONBOARDING_DOCUMENT } from './lib/flags'
import { askDocumentEarly } from './lib/onboarding/early-document'
import './lib/i18n'
import './index.css'

// Opt-in error reporting to our own GlitchTip in Falkenstein. `VITE_ERROR_REPORTING_DSN`
// is deliberately UNSET in every committed env file — errors.beebeeb.io has no DNS record
// yet (task 1369), and `initTelemetry` treats an empty DSN as "stay off": no network calls,
// no init, ever. There is no hardcoded fallback DSN here; that would defeat the point.
initTelemetry({
  dsn: import.meta.env.VITE_ERROR_REPORTING_DSN ?? '',
  client: 'web',
  release: `web@${__APP_VERSION__}`,
  environment: import.meta.env.PROD ? 'production' : 'development',
})

const apiOrigin = new URL(getApiUrl(), window.location.href).origin
installRateLimitBackoff(apiOrigin)
installDeviceRevokedWatch(apiOrigin)
removeStoredWrapKeys()

// What the first page waits for starts beside the first render, not after it: the
// crypto worker, and the code of the page for somebody who was signed in here.
if (!isVaultFreePath(window.location.pathname)) {
  initCrypto().catch(() => { /* the key provider asks again, and says so when it stays away */ })
  fetchFirstPage(window.location.pathname, window.location.search)
  if (window.location.pathname === '/signup' && FEATURE_ONBOARDING_DOCUMENT) {
    askDocumentEarly()
    void import('./pages/onboarding-document').catch(() => {})
  }
}

// Nothing here waits for core's module on the page itself (sizes, prices, share
// links): the pages that use it while they render wait for it with their own code
// (`lazyNamed` in app.tsx).
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// Downloads, video and being offline use it, the first page does not: its own
// requests go first.
if ('serviceWorker' in navigator) {
  const register = () => { navigator.serviceWorker.register('/sw.js').catch(() => {}) }
  if (document.readyState === 'complete') register()
  else window.addEventListener('load', register, { once: true })
}
