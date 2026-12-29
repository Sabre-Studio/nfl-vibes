import { createFileRoute, redirect, useRouter } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { Button } from '@ui-sdk/react/button'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { ArrowRight, KeyRound, Trophy } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { z } from 'zod'

import { loadNavSessionStatus } from '@/lib/auth-actions'
import { authClient } from '@/lib/auth-client'
import { readRequestAuth } from '@/lib/auth-cookie'
import { classifySignInIdentifier, sanitizeRedirectPath } from '@/lib/auth-helpers'
import { db } from '@/lib/db'

const loginSearchSchema = z.object({
  redirect: z.string().optional().catch(undefined),
  error: z.string().optional().catch(undefined),
})

function formatLoginError(errorCode: string | undefined): string | null {
  if (!errorCode) return null
  switch (errorCode) {
    case 'signup_disabled':
    case 'account_not_linked':
    case 'discord_auth_failed':
      return 'Discord sign-in is invite-only for existing Players. Open your personal Invite Link from your League Owner first, or sign in with a Discord account whose verified email matches your claimed Player.'
    case 'discord_cancelled':
      return 'Discord sign-in was cancelled. You can try again below.'
    case 'discord_already_linked':
      return 'That Discord account is already linked to another Player.'
    case 'discord_email_taken':
      return 'The email address on your Discord account is already in use by another Player.'
    case 'discord_claim_expired':
      return 'Your Discord sign-in session expired. Open your Invite Link and try again.'
    case 'already_claimed':
      return 'This Player has already been claimed. Sign in below instead.'
    case 'discord_claim_failed':
      return 'Unable to complete Discord sign-in. Please try again.'
    default:
      return 'Unable to sign in with Discord. NFL Vibes is invite-only for existing Players.'
  }
}

const loadLoginSessionServerFn = createServerFn({ method: 'GET' }).handler(async () => {
  return loadNavSessionStatus(db, readRequestAuth())
})

export const Route = createFileRoute('/login')({
  validateSearch: loginSearchSchema,
  loaderDeps: ({ search }) => ({ redirect: search.redirect }),
  loader: async ({ deps }) => {
    const session = await loadLoginSessionServerFn()
    if (session.isAuthenticated) {
      throw redirect({ href: sanitizeRedirectPath(deps.redirect) })
    }
    return null
  },
  component: LoginRouteComponent,
})

function BrandMark() {
  return (
    <div className="text-foreground flex items-center justify-center gap-2.5 text-sm font-semibold tracking-tight">
      <span className="bg-primary text-primary-foreground grid size-8 place-items-center">
        <Trophy className="size-4" aria-hidden="true" />
      </span>
      <span>NFL Vibes</span>
    </div>
  )
}

function LoginRouteComponent() {
  const search = Route.useSearch()
  const router = useRouter()
  const safeRedirect = sanitizeRedirectPath(search.redirect)
  const initialQueryError = formatLoginError(search.error)

  const [identifier, setIdentifier] = useState('')
  const [password, setPassword] = useState('')
  const [errorMessage, setErrorMessage] = useState<string | null>(initialQueryError)
  const [submitting, setSubmitting] = useState(false)
  const [discordPending, setDiscordPending] = useState(false)

  async function handleDiscordSignIn() {
    if (submitting || discordPending) return
    setDiscordPending(true)
    setErrorMessage(null)

    try {
      const result = await authClient.signIn.social({
        provider: 'discord',
        callbackURL: safeRedirect,
        errorCallbackURL: '/login?error=discord_auth_failed',
      })
      if (result?.error) {
        setErrorMessage(result.error.message || 'Unable to start Discord sign-in right now.')
        setDiscordPending(false)
      }
    } catch {
      setErrorMessage('Unable to start Discord sign-in right now. Please try again.')
      setDiscordPending(false)
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return

    const classified = classifySignInIdentifier(identifier)
    if (!classified) {
      setErrorMessage('Enter your email or username.')
      return
    }
    if (!password) {
      setErrorMessage('Enter your password.')
      return
    }

    setSubmitting(true)
    setErrorMessage(null)

    try {
      const result =
        classified.kind === 'email'
          ? await authClient.signIn.email({
              email: classified.email,
              password,
            })
          : await authClient.signIn.username({
              username: classified.username,
              password,
            })

      if (result.error) {
        setErrorMessage(result.error.message || 'Invalid email, username, or password.')
        return
      }

      await router.invalidate()
      await router.navigate({ href: safeRedirect })
    } catch {
      setErrorMessage('Unable to sign in right now. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className="mx-auto flex min-h-[calc(100vh-4rem)] max-w-md flex-col px-5 py-8 sm:justify-center">
      <BrandMark />
      <section className="border-border bg-card text-card-foreground mt-8 border p-6 sm:p-8">
        <div className="mb-6 flex items-center gap-3">
          <span className="bg-muted text-foreground grid size-11 shrink-0 place-items-center">
            <KeyRound className="size-5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="text-muted-foreground font-mono text-xs font-semibold tracking-[0.16em] uppercase">
              Sign in
            </p>
            <h1 className="text-foreground text-2xl leading-tight font-black tracking-tight uppercase sm:text-3xl">
              Enter your League
            </h1>
          </div>
        </div>

        <form className="mt-6 space-y-5" onSubmit={handleSubmit} noValidate>
          <Field name="identifier" invalid={errorMessage ? true : undefined}>
            <FieldLabel className="text-foreground block text-sm font-medium">
              Email or Username
            </FieldLabel>
            <Input
              value={identifier}
              onValueChange={(value) => {
                setIdentifier(value)
                if (errorMessage) setErrorMessage(null)
              }}
              required
              autoComplete="username"
              autoFocus
              className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring mt-2 h-12 w-full border px-4 text-base outline-none focus-visible:ring-2"
            />
          </Field>

          <Field name="password" invalid={errorMessage ? true : undefined}>
            <FieldLabel className="text-foreground block text-sm font-medium">Password</FieldLabel>
            <Input
              type="password"
              value={password}
              onValueChange={(value) => {
                setPassword(value)
                if (errorMessage) setErrorMessage(null)
              }}
              required
              autoComplete="current-password"
              className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring mt-2 h-12 w-full border px-4 text-base outline-none focus-visible:ring-2"
            />
          </Field>

          {errorMessage && (
            <div
              role="alert"
              className="border-destructive/40 bg-destructive/10 text-destructive border p-3 text-sm font-medium"
            >
              {errorMessage}
            </div>
          )}

          <Button
            type="submit"
            disabled={submitting || discordPending}
            focusableWhenDisabled
            className="bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:outline-ring flex h-12 w-full items-center justify-center gap-2 px-5 text-sm font-semibold tracking-wide uppercase transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 data-disabled:opacity-60"
          >
            <span>{submitting ? 'Signing in…' : 'Sign in'}</span>
            <ArrowRight className="size-4" aria-hidden="true" />
          </Button>
        </form>

        <div className="my-5 flex items-center gap-3">
          <div className="bg-border h-px flex-1" />
          <span className="text-muted-foreground font-mono text-xs tracking-wider uppercase">
            or
          </span>
          <div className="bg-border h-px flex-1" />
        </div>

        <Button
          type="button"
          onClick={handleDiscordSignIn}
          disabled={submitting || discordPending}
          focusableWhenDisabled
          className="border-border bg-background text-foreground hover:bg-muted focus-visible:outline-ring flex h-12 w-full items-center justify-center gap-2 border px-5 text-sm font-semibold tracking-wide uppercase transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 data-disabled:opacity-60"
        >
          <span>{discordPending ? 'Redirecting to Discord…' : 'Continue with Discord'}</span>
        </Button>

        <p className="text-muted-foreground mt-6 border-t pt-5 text-center text-xs leading-relaxed">
          NFL Vibes is invite-only. New Players join through a personal Invite Link from their
          League Owner.
        </p>
      </section>
    </main>
  )
}
