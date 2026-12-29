import { createFileRoute, redirect, useRouter } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { Button } from '@ui-sdk/react/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { CheckCircle2, KeyRound, Link2, LogOut, ShieldCheck, UserRound } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { z } from 'zod'

import { addCredentialFallback, loadAccountSettings } from '@/lib/account-settings'
import { signOutUser } from '@/lib/auth-actions'
import { authClient } from '@/lib/auth-client'
import { clearAuthCookie, readRequestAuth } from '@/lib/auth-cookie'
import { db } from '@/lib/db'

type FallbackFormField = 'email' | 'username' | 'password'

const accountSearchSchema = z.object({
  linked: z.string().optional().catch(undefined),
  error: z.string().optional().catch(undefined),
})

function formatAccountError(errorCode: string | undefined): string | null {
  if (!errorCode) return null
  switch (errorCode) {
    case 'account_already_linked_to_different_user':
    case 'discord_already_linked':
      return 'That Discord account is already linked to another Player.'
    case 'discord_link_failed':
      return 'Unable to link your Discord account. Please try again.'
    default:
      return 'Unable to complete that account action. Please try again.'
  }
}

const loadAccountSettingsServerFn = createServerFn({ method: 'GET' }).handler(async () => {
  return loadAccountSettings(db, readRequestAuth())
})

const addCredentialFallbackServerFn = createServerFn({ method: 'POST' })
  .validator((input: { username: string; password: string; email?: string }) =>
    z
      .object({
        username: z.string(),
        password: z.string(),
        email: z.string().optional(),
      })
      .parse(input),
  )
  .handler(async ({ data }) => {
    return addCredentialFallback(db, readRequestAuth(), {
      username: data.username,
      password: data.password,
      email: data.email,
    })
  })

const signOutAccountServerFn = createServerFn({ method: 'POST' }).handler(async () => {
  return signOutUser(db, readRequestAuth(), {
    clearLegacyCookie: clearAuthCookie,
  })
})

export const Route = createFileRoute('/account')({
  validateSearch: accountSearchSchema,
  loader: async () => {
    const result = await loadAccountSettingsServerFn()
    if (result.status === 'unauthenticated') {
      throw redirect({ to: '/login', search: { redirect: '/account' } })
    }
    if (result.status === 'unclaimed') {
      throw redirect({ to: '/claim' })
    }
    return {
      user: result.user,
      providers: result.providers,
    }
  },
  component: AccountSettingsRouteComponent,
})

function AccountSettingsRouteComponent() {
  const { user, providers } = Route.useLoaderData()
  const search = Route.useSearch()
  const router = useRouter()

  const needsEmail = user.email === null
  const [email, setEmail] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FallbackFormField, string>>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [bannerError, setBannerError] = useState<string | null>(formatAccountError(search.error))
  const [credentialSaved, setCredentialSaved] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [linkingDiscord, setLinkingDiscord] = useState(false)
  const [signingOut, setSigningOut] = useState(false)

  function clearFieldError(field: FallbackFormField) {
    if (fieldErrors[field]) {
      setFieldErrors((prev) => {
        const next = { ...prev }
        delete next[field]
        return next
      })
    }
    if (formError) setFormError(null)
  }

  async function handleLinkDiscord() {
    if (linkingDiscord || submitting || signingOut) return
    setLinkingDiscord(true)
    setBannerError(null)

    try {
      const result = await authClient.linkSocial({
        provider: 'discord',
        callbackURL: '/account?linked=discord',
        errorCallbackURL: '/account?error=discord_link_failed',
      })
      if (result?.error) {
        setBannerError(result.error.message || 'Unable to start Discord linking right now.')
        setLinkingDiscord(false)
      }
    } catch {
      setBannerError('Unable to start Discord linking right now. Please try again.')
      setLinkingDiscord(false)
    }
  }

  async function handleAddCredentials(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting || linkingDiscord || signingOut) return

    if (needsEmail && !email.trim()) {
      setFieldErrors({ email: 'Enter a valid email address.' })
      return
    }
    if (!username.trim()) {
      setFieldErrors({ username: 'Username must be 3–30 characters.' })
      return
    }
    if (password.length < 8) {
      setFieldErrors({ password: 'Password must be at least 8 characters.' })
      return
    }

    setSubmitting(true)
    setFieldErrors({})
    setFormError(null)
    setBannerError(null)

    try {
      const result = await addCredentialFallbackServerFn({
        data: {
          username: username.trim(),
          password,
          ...(needsEmail ? { email: email.trim() } : {}),
        },
      })

      switch (result.status) {
        case 'ok':
          setUsername('')
          setPassword('')
          setEmail('')
          setCredentialSaved(true)
          await router.invalidate()
          return
        case 'invalid_email':
        case 'email_taken':
          setFieldErrors({ email: result.message })
          return
        case 'invalid_username':
        case 'username_taken':
          setFieldErrors({ username: result.message })
          return
        case 'invalid_password':
          setFieldErrors({ password: result.message })
          return
        case 'already_has_password':
          setFormError(result.message)
          await router.invalidate()
          return
        case 'unclaimed':
          await router.invalidate()
          await router.navigate({ to: '/claim' })
          return
        case 'unauthenticated':
          await router.invalidate()
          await router.navigate({ to: '/login', search: { redirect: '/account' } })
          return
        default: {
          const exhaustive: never = result
          throw new Error(`Unhandled credential fallback status: ${String(exhaustive)}`)
        }
      }
    } catch {
      setFormError('Unable to save your username and password right now. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  async function handleSignOut() {
    if (signingOut) return
    setSigningOut(true)
    try {
      await signOutAccountServerFn()
      await router.invalidate()
      await router.navigate({ to: '/login' })
    } finally {
      setSigningOut(false)
    }
  }

  return (
    <main className="mx-auto flex max-w-2xl flex-col gap-6 px-5 py-8 sm:px-8 sm:py-10">
      <header className="flex items-center gap-3">
        <span className="bg-muted text-foreground grid size-11 shrink-0 place-items-center">
          <UserRound className="size-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="text-muted-foreground font-mono text-xs font-semibold tracking-[0.16em] uppercase">
            Account settings
          </p>
          <h1 className="text-foreground text-2xl leading-tight font-black tracking-tight uppercase sm:text-3xl">
            {user.displayName}
          </h1>
        </div>
      </header>

      {search.linked === 'discord' && (
        <div
          role="status"
          className="border-primary/40 bg-primary/10 text-foreground flex items-center gap-2.5 border p-3.5 text-sm font-medium"
        >
          <CheckCircle2 className="text-primary size-4 shrink-0" aria-hidden="true" />
          <span>Discord is now linked to your account. You can sign in with Discord anytime.</span>
        </div>
      )}

      {credentialSaved && (
        <div
          role="status"
          className="border-primary/40 bg-primary/10 text-foreground flex items-center gap-2.5 border p-3.5 text-sm font-medium"
        >
          <CheckCircle2 className="text-primary size-4 shrink-0" aria-hidden="true" />
          <span>Username and password sign-in is now configured for your account.</span>
        </div>
      )}

      {bannerError && (
        <div
          role="alert"
          className="border-destructive/40 bg-destructive/10 text-destructive border p-3.5 text-sm font-medium"
        >
          {bannerError}
        </div>
      )}

      <section className="border-border bg-card text-card-foreground border p-6">
        <h2 className="text-muted-foreground font-mono text-xs font-semibold tracking-[0.16em] uppercase">
          Profile
        </h2>
        <dl className="mt-4 grid gap-4 sm:grid-cols-3">
          <div>
            <dt className="text-muted-foreground text-xs font-medium uppercase">Display Name</dt>
            <dd className="text-foreground mt-1 text-sm font-semibold">{user.displayName}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-xs font-medium uppercase">Email</dt>
            <dd className="text-foreground mt-1 truncate text-sm font-semibold">
              {user.email ?? 'Not set'}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-xs font-medium uppercase">Username</dt>
            <dd className="text-foreground mt-1 text-sm font-semibold">
              {user.displayUsername ?? user.username ?? 'Not set'}
            </dd>
          </div>
        </dl>
      </section>

      <section className="border-border bg-card text-card-foreground border p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <Link2 className="text-foreground size-4 shrink-0" aria-hidden="true" />
              <h2 className="text-foreground text-base font-bold tracking-tight uppercase">
                Discord
              </h2>
            </div>
            <p className="text-muted-foreground mt-1.5 text-sm leading-relaxed">
              {providers.hasDiscord
                ? 'Your Discord account is connected. You can use Discord to sign in on any device.'
                : 'Link your Discord account for one-click sign-in. Your Discord account can use a different email address than your NFL Vibes email.'}
            </p>
          </div>

          {providers.hasDiscord ? (
            <span className="border-primary/40 bg-primary/10 text-primary inline-flex shrink-0 items-center gap-1.5 border px-3 py-1 font-mono text-xs font-semibold tracking-wider uppercase">
              <ShieldCheck className="size-3.5" aria-hidden="true" />
              Connected
            </span>
          ) : (
            <Button
              type="button"
              onClick={() => void handleLinkDiscord()}
              disabled={linkingDiscord || submitting || signingOut}
              focusableWhenDisabled
              className="border-border bg-background text-foreground hover:bg-muted focus-visible:outline-ring inline-flex h-10 shrink-0 items-center justify-center gap-2 border px-4 text-xs font-semibold tracking-wide uppercase transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 data-disabled:opacity-60"
            >
              <span>{linkingDiscord ? 'Redirecting to Discord…' : 'Link Discord'}</span>
            </Button>
          )}
        </div>
      </section>

      <section className="border-border bg-card text-card-foreground border p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <KeyRound className="text-foreground size-4 shrink-0" aria-hidden="true" />
              <h2 className="text-foreground text-base font-bold tracking-tight uppercase">
                Username &amp; Password
              </h2>
            </div>
            <p className="text-muted-foreground mt-1.5 text-sm leading-relaxed">
              {providers.hasPassword
                ? 'You can sign in anytime with your email or Username and password.'
                : 'Add a unique Username and password as a fallback sign-in method. Your Display Name and Discord connection stay untouched.'}
            </p>
          </div>

          {providers.hasPassword && (
            <span className="border-primary/40 bg-primary/10 text-primary inline-flex shrink-0 items-center gap-1.5 border px-3 py-1 font-mono text-xs font-semibold tracking-wider uppercase">
              <ShieldCheck className="size-3.5" aria-hidden="true" />
              Configured
            </span>
          )}
        </div>

        {!providers.hasPassword && (
          <form className="mt-6 space-y-5 border-t pt-6" onSubmit={handleAddCredentials} noValidate>
            {needsEmail && (
              <Field name="email" invalid={fieldErrors.email ? true : undefined}>
                <FieldLabel className="text-foreground block text-sm font-medium">Email</FieldLabel>
                <Input
                  type="email"
                  value={email}
                  onValueChange={(value) => {
                    setEmail(value)
                    clearFieldError('email')
                  }}
                  required
                  autoComplete="email"
                  className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring mt-2 h-11 w-full border px-3.5 text-base outline-none focus-visible:ring-2"
                />
                {fieldErrors.email && (
                  <FieldError match className="text-destructive mt-2 text-sm font-medium">
                    {fieldErrors.email}
                  </FieldError>
                )}
              </Field>
            )}

            <Field name="username" invalid={fieldErrors.username ? true : undefined}>
              <FieldLabel className="text-foreground block text-sm font-medium">Username</FieldLabel>
              <Input
                value={username}
                onValueChange={(value) => {
                  setUsername(value)
                  clearFieldError('username')
                }}
                required
                maxLength={30}
                autoComplete="username"
                className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring mt-2 h-11 w-full border px-3.5 text-base outline-none focus-visible:ring-2"
              />
              <FieldDescription className="text-muted-foreground mt-2 text-xs leading-relaxed">
                3–30 letters, numbers, underscores, or periods. Separate from your Display Name.
              </FieldDescription>
              {fieldErrors.username && (
                <FieldError match className="text-destructive mt-2 text-sm font-medium">
                  {fieldErrors.username}
                </FieldError>
              )}
            </Field>

            <Field name="password" invalid={fieldErrors.password ? true : undefined}>
              <FieldLabel className="text-foreground block text-sm font-medium">Password</FieldLabel>
              <Input
                type="password"
                value={password}
                onValueChange={(value) => {
                  setPassword(value)
                  clearFieldError('password')
                }}
                required
                minLength={8}
                maxLength={128}
                autoComplete="new-password"
                className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring mt-2 h-11 w-full border px-3.5 text-base outline-none focus-visible:ring-2"
              />
              <FieldDescription className="text-muted-foreground mt-2 text-xs leading-relaxed">
                At least 8 characters.
              </FieldDescription>
              {fieldErrors.password && (
                <FieldError match className="text-destructive mt-2 text-sm font-medium">
                  {fieldErrors.password}
                </FieldError>
              )}
            </Field>

            {formError && (
              <div
                role="alert"
                className="border-destructive/40 bg-destructive/10 text-destructive border p-3 text-sm font-medium"
              >
                {formError}
              </div>
            )}

            <Button
              type="submit"
              disabled={submitting || linkingDiscord || signingOut}
              focusableWhenDisabled
              className="bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:outline-ring inline-flex h-11 items-center justify-center px-5 text-xs font-semibold tracking-wide uppercase transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 data-disabled:opacity-60"
            >
              <span>{submitting ? 'Saving…' : 'Add Username & Password'}</span>
            </Button>
          </form>
        )}
      </section>

      <section className="border-border bg-card text-card-foreground border p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-foreground text-base font-bold tracking-tight uppercase">Session</h2>
            <p className="text-muted-foreground mt-1 text-sm">
              Sign out of NFL Vibes on this browser.
            </p>
          </div>
          <Button
            type="button"
            onClick={() => void handleSignOut()}
            disabled={signingOut}
            focusableWhenDisabled
            className="border-border bg-background text-foreground hover:bg-muted focus-visible:outline-ring inline-flex h-10 items-center justify-center gap-2 border px-4 text-xs font-semibold tracking-wide uppercase transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 data-disabled:opacity-60"
          >
            <LogOut className="size-4" aria-hidden="true" />
            <span>{signingOut ? 'Signing out…' : 'Sign out'}</span>
          </Button>
        </div>
      </section>
    </main>
  )
}
