import { createFileRoute, redirect, useRouter } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { Button } from '@ui-sdk/react/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { ArrowRight, ShieldCheck, Trophy } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { z } from 'zod'

import {
  clearAuthCookie,
  readRequestAuth,
  readRequestOrigin,
  writeDiscordClaimNonceCookie,
} from '@/lib/auth-cookie'
import { db } from '@/lib/db'
import { startInAppDiscordClaim } from '@/lib/discord-claim'
import { claimInAppWithCredentials, loadInAppClaimState } from '@/lib/in-app-claim'

type ClaimFormField = 'email' | 'username' | 'password'

const claimSearchSchema = z.object({
  error: z.string().optional().catch(undefined),
})

function formatClaimError(errorCode: string | undefined): string | null {
  if (!errorCode) return null
  switch (errorCode) {
    case 'discord_already_linked':
      return 'That Discord account is already linked to another Player.'
    case 'discord_email_taken':
      return 'The email address on your Discord account is already in use by another Player.'
    case 'discord_cancelled':
      return 'Discord sign-in was cancelled. You can try again or use email and password.'
    case 'discord_claim_expired':
      return 'Your Discord sign-in session expired. Please try again.'
    case 'discord_claim_failed':
      return 'Unable to complete Discord sign-in. Please try again.'
    default:
      return 'Unable to complete Discord sign-in. Please try again.'
  }
}

const loadInAppClaimServerFn = createServerFn({ method: 'GET' }).handler(async () => {
  return loadInAppClaimState(db, readRequestAuth())
})

const claimInAppServerFn = createServerFn({ method: 'POST' })
  .validator((input: { email: string; username: string; password: string }) =>
    z
      .object({
        email: z.string(),
        username: z.string(),
        password: z.string(),
      })
      .parse(input),
  )
  .handler(async ({ data }) => {
    const result = await claimInAppWithCredentials(db, readRequestAuth(), {
      email: data.email,
      username: data.username,
      password: data.password,
      clearLegacyCookie: clearAuthCookie,
    })

    if (result.status === 'claimed') {
      return {
        status: 'claimed' as const,
        userId: result.userId,
        displayName: result.displayName,
        email: result.email,
        username: result.username,
      }
    }

    return result
  })

const startInAppDiscordClaimServerFn = createServerFn({ method: 'POST' }).handler(async () => {
  const result = await startInAppDiscordClaim(db, readRequestAuth(), {
    origin: readRequestOrigin(),
  })

  if (result.status === 'ok') {
    writeDiscordClaimNonceCookie(result.nonceCookieValue)
    return {
      status: 'ok' as const,
      authorizeUrl: result.authorizeUrl,
    }
  }

  return result
})

export const Route = createFileRoute('/claim')({
  validateSearch: claimSearchSchema,
  loader: async () => {
    const state = await loadInAppClaimServerFn()
    if (state.status === 'unauthenticated') {
      throw redirect({ to: '/login' })
    }
    if (state.status === 'already_claimed') {
      throw redirect({ to: '/' })
    }
    return state.user
  },
  component: ClaimRouteComponent,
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

function ClaimRouteComponent() {
  const user = Route.useLoaderData()
  const search = Route.useSearch()
  const router = useRouter()

  const [email, setEmail] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<ClaimFormField, string>>>({})
  const [formError, setFormError] = useState<string | null>(formatClaimError(search.error))
  const [submitting, setSubmitting] = useState(false)
  const [discordPending, setDiscordPending] = useState(false)

  async function handleDiscordClaim() {
    if (submitting || discordPending) return
    setDiscordPending(true)
    setFieldErrors({})
    setFormError(null)

    try {
      const result = await startInAppDiscordClaimServerFn()
      switch (result.status) {
        case 'ok':
          window.location.assign(result.authorizeUrl)
          return
        case 'already_claimed':
          await router.invalidate()
          await router.navigate({ to: '/' })
          return
        case 'unauthenticated':
          await router.invalidate()
          await router.navigate({ to: '/login' })
          return
        case 'not_configured':
          setFormError(result.message)
          setDiscordPending(false)
          return
        default: {
          const exhaustive: never = result
          throw new Error(`Unhandled Discord claim status: ${String(exhaustive)}`)
        }
      }
    } catch {
      setFormError('Unable to start Discord sign-in right now. Please try again.')
      setDiscordPending(false)
    }
  }

  function clearFieldError(field: ClaimFormField) {
    if (fieldErrors[field]) {
      setFieldErrors((prev) => {
        const next = { ...prev }
        delete next[field]
        return next
      })
    }
    if (formError) setFormError(null)
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting || discordPending) return

    if (!email.trim()) {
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

    try {
      const result = await claimInAppServerFn({
        data: {
          email: email.trim(),
          username: username.trim(),
          password,
        },
      })

      switch (result.status) {
        case 'claimed':
          await router.invalidate()
          await router.navigate({ to: '/' })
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
        case 'already_claimed':
          await router.invalidate()
          await router.navigate({ to: '/' })
          return
        case 'unauthenticated':
          await router.invalidate()
          await router.navigate({ to: '/login' })
          return
        default: {
          const exhaustive: never = result
          throw new Error(`Unhandled claim status: ${String(exhaustive)}`)
        }
      }
    } catch {
      setFormError('Unable to save your sign-in credentials right now. Please try again.')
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
            <ShieldCheck className="size-5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="text-muted-foreground font-mono text-xs font-semibold tracking-[0.16em] uppercase">
              Sign-in setup
            </p>
            <h1 className="text-foreground text-2xl leading-tight font-black tracking-tight uppercase sm:text-3xl">
              Secure your Player
            </h1>
          </div>
        </div>

        <p className="text-muted-foreground text-sm leading-relaxed">
          You&apos;re signed in as{' '}
          <span className="text-foreground font-semibold">{user.displayName}</span>. Add an email,
          Username, and password to sign in on any device. Your Display Name, Picks, standings, and
          League history stay intact.
        </p>

        <form className="mt-7 space-y-5" onSubmit={handleSubmit} noValidate>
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
              autoFocus
              className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring mt-2 h-12 w-full border px-4 text-base outline-none focus-visible:ring-2"
            />
            {fieldErrors.email && (
              <FieldError match className="text-destructive mt-2 text-sm font-medium">
                {fieldErrors.email}
              </FieldError>
            )}
          </Field>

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
              className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring mt-2 h-12 w-full border px-4 text-base outline-none focus-visible:ring-2"
            />
            <FieldDescription className="text-muted-foreground mt-2 text-xs leading-relaxed">
              Your unique sign-in handle (3–30 letters, numbers, underscores, or periods). Separate
              from your Display Name.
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
              className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring mt-2 h-12 w-full border px-4 text-base outline-none focus-visible:ring-2"
            />
            <FieldDescription className="text-muted-foreground mt-2 text-xs leading-relaxed">
              At least 8 characters. Use your email or Username plus this password to sign in on any
              device.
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
            disabled={submitting || discordPending}
            focusableWhenDisabled
            className="bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:outline-ring flex h-12 w-full items-center justify-center gap-2 px-5 text-sm font-semibold tracking-wide uppercase transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 data-disabled:opacity-60"
          >
            <span>{submitting ? 'Saving credentials…' : 'Save sign-in credentials'}</span>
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
          onClick={handleDiscordClaim}
          disabled={submitting || discordPending}
          focusableWhenDisabled
          className="border-border bg-background text-foreground hover:bg-muted focus-visible:outline-ring flex h-12 w-full items-center justify-center gap-2 border px-5 text-sm font-semibold tracking-wide uppercase transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 data-disabled:opacity-60"
        >
          <span>{discordPending ? 'Redirecting to Discord…' : 'Continue with Discord'}</span>
        </Button>
      </section>
    </main>
  )
}
