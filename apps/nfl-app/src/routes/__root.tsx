import type { QueryClient } from '@tanstack/react-query'
import {
  Outlet,
  HeadContent,
  Scripts,
  Link,
  createRootRouteWithContext,
  useRouter,
} from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { Button } from '@ui-sdk/react/button'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import { LogOut, Menu, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'

import { useNflDevtoolsBridge } from '@/components/devtools/use-nfl-devtools'
import { Providers } from '@/components/providers'
import { ThemeToggle } from '@/components/theme-toggle'
import { loadNavSessionStatus, signOutUser } from '@/lib/auth-actions'
import { clearAuthCookie, readRequestAuth } from '@/lib/auth-cookie'
import { db } from '@/lib/db'

import appCss from '../index.css?url'

const loadNavSessionStatusServerFn = createServerFn({ method: 'GET' }).handler(async () => {
  return loadNavSessionStatus(db, readRequestAuth())
})

const signOutServerFn = createServerFn({ method: 'POST' }).handler(async () => {
  return signOutUser(db, readRequestAuth(), {
    clearLegacyCookie: clearAuthCookie,
  })
})

const NAV_LINKS = [
  { to: '/', label: 'Home' },
  { to: '/picks', label: 'Picks' },
  { to: '/standings', label: 'Standings' },
  { to: '/bracket', label: 'Bracket' },
  { to: '/history', label: 'History' },
] as const

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient
}>()({
  loader: async () => loadNavSessionStatusServerFn(),
  head: () => ({
    meta: [
      {
        charSet: 'utf-8',
      },
      {
        name: 'viewport',
        content: 'width=device-width, initial-scale=1',
      },
      {
        title: 'NFL Vibes',
      },
    ],
    links: [
      {
        rel: 'stylesheet',
        href: appCss,
      },
    ],
  }),
  component: RootComponent,
})

function RootDocument({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body>
        <Providers>{children}</Providers>
        <Scripts />
      </body>
    </html>
  )
}

function RootComponent() {
  useNflDevtoolsBridge()
  const { isAuthenticated, isAdmin } = Route.useLoaderData()
  const router = useRouter()
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [signingOut, setSigningOut] = useState(false)

  const links = isAdmin ? [...NAV_LINKS, { to: '/admin' as const, label: 'Admin' }] : NAV_LINKS

  async function handleSignOut() {
    if (signingOut) return
    setSigningOut(true)
    setMobileMenuOpen(false)
    try {
      await signOutServerFn()
      await router.invalidate()
      await router.navigate({ to: '/login' })
    } finally {
      setSigningOut(false)
    }
  }

  return (
    <RootDocument>
      <nav aria-label="Primary" className="relative border-b">
        <Collapsible open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
          <div className="flex items-center justify-between px-4 py-2 sm:px-8">
            <div className="flex items-center gap-2 sm:hidden">
              <CollapsibleTrigger
                aria-label="Toggle navigation menu"
                className="text-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-ring inline-flex size-8 items-center justify-center rounded-(--ui-radius) focus-visible:outline-2 focus-visible:outline-offset-2"
              >
                {mobileMenuOpen ? (
                  <X className="size-5" aria-hidden="true" />
                ) : (
                  <Menu className="size-5" aria-hidden="true" />
                )}
              </CollapsibleTrigger>
              <Link
                to="/"
                onClick={() => setMobileMenuOpen(false)}
                className="text-foreground text-base font-bold tracking-tight"
              >
                NFL Vibes
              </Link>
            </div>

            <div className="hidden items-center gap-4 sm:flex">
              {links.map((link) => (
                <Link
                  key={link.to}
                  to={link.to}
                  className="text-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-ring inline-flex h-8 items-center rounded-(--ui-radius) px-2 py-1 text-base font-normal select-none focus-visible:outline-2 focus-visible:outline-offset-2 [&.active]:font-bold"
                >
                  {link.label}
                </Link>
              ))}
            </div>

            <div className="flex items-center gap-2">
              {isAuthenticated && (
                <Button
                  type="button"
                  disabled={signingOut}
                  onClick={() => void handleSignOut()}
                  className="text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-ring hidden h-8 items-center gap-1.5 rounded-(--ui-radius) px-2.5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 data-disabled:opacity-60 sm:inline-flex"
                >
                  <LogOut className="size-4" aria-hidden="true" />
                  <span>{signingOut ? 'Signing out…' : 'Sign out'}</span>
                </Button>
              )}
              <ThemeToggle />
            </div>
          </div>

          <CollapsiblePanel className="bg-background border-border absolute inset-x-0 top-full z-40 border-b px-4 py-2 shadow-lg sm:hidden">
            <div className="flex flex-col gap-1">
              {links.map((link) => (
                <Link
                  key={link.to}
                  to={link.to}
                  onClick={() => setMobileMenuOpen(false)}
                  className="text-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-ring inline-flex h-9 items-center rounded-(--ui-radius) px-2 py-1.5 text-base font-normal select-none focus-visible:outline-2 focus-visible:outline-offset-2 [&.active]:font-bold"
                >
                  {link.label}
                </Link>
              ))}
              {isAuthenticated && (
                <Button
                  type="button"
                  disabled={signingOut}
                  onClick={() => void handleSignOut()}
                  className="text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-ring mt-1 inline-flex h-9 items-center gap-2 rounded-(--ui-radius) border-t px-2 pt-2 pb-1.5 text-left text-base font-normal focus-visible:outline-2 focus-visible:outline-offset-2 data-disabled:opacity-60"
                >
                  <LogOut className="size-4" aria-hidden="true" />
                  <span>{signingOut ? 'Signing out…' : 'Sign out'}</span>
                </Button>
              )}
            </div>
          </CollapsiblePanel>
        </Collapsible>
      </nav>
      <Outlet />
    </RootDocument>
  )
}
