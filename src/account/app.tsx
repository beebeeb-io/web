// The account app: theme, router, session, toasts and the routes of account.beebeeb.io.
// No Drive provider is mounted here (no keys, vault, sync or drive data).
import { Component, Fragment, useLayoutEffect, type ReactNode } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom'
import { ThemeProvider } from '../lib/theme-context'
import { reportError } from '@beebeeb/shared'
import { ToastProvider } from '../components/toast'
import { SessionProvider, useSession } from './session'
import { onRouteChange } from './key'
import { captureVisit } from './return'
import { useSignInSwitch } from './shell'
import { SignIn } from './pages/sign-in-page'
import { Authorize } from './pages/authorize'
import { Device } from './pages/device'
import { FullPageSpinner } from './pages/gate'
import { Email } from './pages/email'
import { Overview } from './pages/overview'
import { Passkeys } from './pages/passkeys'
import { Password } from './pages/password'
import { Security } from './pages/security'
import { Sessions } from './pages/sessions'
import { SignOut } from './pages/sign-out'

/** The key is freed when the route leaves the sign-in flow; a new # or ?code= is taken out of the bar
 *  before the page paints. Only while the server's switch is on: with it off the address bar is left as it was. */
function RouteWatcher({ on }: { on: boolean }) {
  const location = useLocation()
  useLayoutEffect(() => {
    if (!on) return
    captureVisit()
    onRouteChange(location.pathname)
  }, [on, location])
  return null
}

/** A crash shows a plain message instead of a blank page. (Drive's boundary renders a Drive page.) */
class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(error: Error) {
    reportError(error)
  }
  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 bg-paper px-4 text-center">
        <p className="text-[15px] font-semibold text-ink">Something went wrong on this page.</p>
        <button type="button" onClick={() => window.location.reload()} className="text-[13px] text-amber-deep hover:underline">
          Reload the page
        </button>
      </div>
    )
  }
}

/** Signed-out visitors go to /sign-in; a 401 later on lands them there too. */
function Guard({ children }: { children: ReactNode }) {
  const { user, loading } = useSession()
  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-paper">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-line border-t-amber" />
      </div>
    )
  }
  if (!user) return <Navigate to="/sign-in" replace />
  // Each account starts with a page of its own.
  return <Fragment key={user.user_id}>{children}</Fragment>
}

export function AccountApp() {
  // With the server's switch off, the routes and the frame are those of main: no /authorize,
  // /device, /password, /email or /passkeys.
  const signInSwitch = useSignInSwitch()
  const switchOn = signInSwitch === 'on'
  return (
    <ErrorBoundary>
      <ThemeProvider>
        <BrowserRouter>
          <RouteWatcher on={switchOn} />
          <SessionProvider>
            <ToastProvider>
              <Routes>
                <Route path="/sign-in" element={<SignIn />} />
                {switchOn && <Route path="/authorize" element={<Authorize />} />}
                {switchOn && <Route path="/device" element={<Device />} />}
                {switchOn && <Route path="/password" element={<Password />} />}
                {switchOn && <Route path="/email" element={<Email />} />}
                {switchOn && <Route path="/passkeys" element={<Passkeys />} />}
                {signInSwitch === 'checking' && ['/authorize', '/device', '/password', '/email', '/passkeys'].map((p) => (
                  <Route key={p} path={p} element={<FullPageSpinner />} />
                ))}
                <Route path="/sign-out" element={<SignOut />} />
                <Route path="/" element={<Guard><Overview /></Guard>} />
                <Route path="/security" element={<Guard><Security /></Guard>} />
                <Route path="/sessions" element={<Guard><Sessions /></Guard>} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </ToastProvider>
          </SessionProvider>
        </BrowserRouter>
      </ThemeProvider>
    </ErrorBoundary>
  )
}
