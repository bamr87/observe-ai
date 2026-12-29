import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { SignIn } from '@/components/sign-in'
import { ThemeProvider } from '@/components/theme-provider'
import { signIn, takeCodeFromAddress, whoAmI } from '@/lib/session'
import { enterAs, whenSignedOut, type Me } from '@/lib/tenant'
import './index.css'

const root = createRoot(document.getElementById('root')!)

// The dashboard's stores read local storage as they load, so it is imported
// only once the tenant is known.
const Dashboard = lazy(() => import('./dashboard-root'))

function open(me: Me) {
  enterAs(me)
  root.render(
    <StrictMode>
      <Suspense>
        <Dashboard />
      </Suspense>
    </StrictMode>,
  )
}

function askToSignIn(notice?: string) {
  root.render(
    <StrictMode>
      <ThemeProvider>
        <SignIn notice={notice} onSignedIn={open} />
      </ThemeProvider>
    </StrictMode>,
  )
}

async function start() {
  const code = takeCodeFromAddress()
  if (code) {
    const { me, error } = await signIn({ code })
    if (me) return open(me)
    const existing = await whoAmI()
    return existing ? open(existing) : askToSignIn(error)
  }
  try {
    const me = await whoAmI()
    return me ? open(me) : askToSignIn()
  } catch {
    askToSignIn('The server cannot be reached. Check that it is running, then reload this page.')
  }
}

whenSignedOut(() => askToSignIn('Your session has ended. Sign in again to continue.'))
void start()
