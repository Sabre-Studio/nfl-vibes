'use client'

import { Link } from '@tanstack/react-router'
import { Button } from '@ui-sdk/react/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { ArrowRight, Link2, Trophy, X } from 'lucide-react'
import { useState, type FormEvent, type ReactNode } from 'react'

import type { ClaimField } from '@/lib/claim-user'
import type { JoinRenderState, JoinSubmitResponse } from '@/lib/join-handlers'

export type InviteClaimFormValues = {
  displayName: string
  email: string
  username: string
  password: string
}

export type InviteDiscordStartResponse =
  | { status: 'ok'; authorizeUrl: string }
  | { status: 'not_configured'; message: string }
  | { status: 'invalid_display_name'; message: string }
  | { status: 'already_entered_same_browser'; leagueId: string }
  | { status: 'already_player'; leagueId: string; leagueName: string }
  | { status: 'used'; leagueName: string; ownerName: string }
  | { status: 'not_found' }

export interface InviteEntryViewProps {
  state: JoinRenderState
  onSubmit: (values: InviteClaimFormValues) => Promise<JoinSubmitResponse>
  onContinueWithDiscord?: (displayName: string) => Promise<InviteDiscordStartResponse>
  onEntered?: (leagueId: string) => void
}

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

function InviteMessageCard({
  icon,
  eyebrow,
  title,
  body,
  children,
}: {
  icon: ReactNode
  eyebrow: string
  title: string
  body: string
  children?: ReactNode
}) {
  return (
    <main className="mx-auto flex min-h-[calc(100vh-4rem)] max-w-md flex-col px-5 py-8 sm:justify-center">
      <BrandMark />
      <section className="border-border bg-card text-card-foreground mt-8 border p-6 text-center sm:p-8">
        <span className="bg-muted text-foreground mx-auto grid size-12 place-items-center">
          {icon}
        </span>
        <p className="text-muted-foreground mt-5 font-mono text-xs font-semibold tracking-[0.16em] uppercase">
          {eyebrow}
        </p>
        <h1 className="text-foreground mt-2 text-2xl font-black tracking-tight uppercase sm:text-3xl">
          {title}
        </h1>
        <p className="text-muted-foreground mt-4 text-sm leading-relaxed">{body}</p>
        {children}
      </section>
    </main>
  )
}

export function InviteEntryView({
  state,
  onSubmit,
  onContinueWithDiscord,
  onEntered,
}: InviteEntryViewProps) {
  const [viewState, setViewState] = useState<JoinRenderState>(state)
  const [displayName, setDisplayName] = useState(state.status === 'fresh' ? state.displayName : '')
  const [email, setEmail] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<ClaimField, string>>>({})
  const [discordError, setDiscordError] = useState<string | null>(null)
  const [alreadyPlayer, setAlreadyPlayer] = useState<{
    leagueId: string
    leagueName: string
  } | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [discordPending, setDiscordPending] = useState(false)

  if (viewState.status === 'used') {
    return (
      <InviteMessageCard
        icon={<X className="size-6" aria-hidden="true" />}
        eyebrow="Invite Link used"
        title="This invite link is no longer active"
        body={`If you already claimed your Player, sign in with your email or Username. Otherwise, ask ${viewState.ownerName} to send a fresh Invite Link.`}
      >
        <div className="mt-6">
          <Link
            to="/login"
            className="bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:outline-ring inline-flex h-11 w-full items-center justify-center gap-2 px-5 text-sm font-semibold tracking-wide uppercase transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
          >
            <span>Already claimed? Sign in</span>
            <ArrowRight className="size-4" aria-hidden="true" />
          </Link>
        </div>
      </InviteMessageCard>
    )
  }

  if (viewState.status === 'not_found') {
    return (
      <InviteMessageCard
        icon={<X className="size-6" aria-hidden="true" />}
        eyebrow="Invite Link"
        title="Invite not found"
        body="Check that you opened the whole link, or ask your League's Owner to send your Invite Link again."
      />
    )
  }

  const trimmedDisplayName = displayName.trim()

  function clearFieldError(field: ClaimField) {
    if (fieldErrors[field]) {
      setFieldErrors((prev) => {
        const next = { ...prev }
        delete next[field]
        return next
      })
    }
  }

  async function handleDiscordClaim() {
    if (!onContinueWithDiscord || submitting || discordPending) return

    if (!trimmedDisplayName) {
      setFieldErrors({ displayName: 'Enter a display name.' })
      return
    }

    setDiscordPending(true)
    setFieldErrors({})
    setDiscordError(null)
    setAlreadyPlayer(null)

    try {
      const result = await onContinueWithDiscord(trimmedDisplayName)
      switch (result.status) {
        case 'ok':
          window.location.assign(result.authorizeUrl)
          return
        case 'already_entered_same_browser':
          onEntered?.(result.leagueId)
          return
        case 'invalid_display_name':
          setFieldErrors({ displayName: result.message })
          setDiscordPending(false)
          return
        case 'not_configured':
          setDiscordError(result.message)
          setDiscordPending(false)
          return
        case 'used':
          setViewState({
            status: 'used',
            leagueName: result.leagueName,
            ownerName: result.ownerName,
          })
          setDiscordPending(false)
          return
        case 'not_found':
          setViewState({ status: 'not_found' })
          setDiscordPending(false)
          return
        case 'already_player':
          setAlreadyPlayer({
            leagueId: result.leagueId,
            leagueName: result.leagueName,
          })
          setDiscordPending(false)
          return
        default: {
          const exhaustive: never = result
          throw new Error(`Unhandled Discord invite status: ${String(exhaustive)}`)
        }
      }
    } catch {
      setDiscordError('Unable to start Discord sign-in right now. Please try again.')
      setDiscordPending(false)
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting || discordPending) return

    if (!trimmedDisplayName) {
      setFieldErrors({ displayName: 'Enter a display name.' })
      return
    }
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
    setAlreadyPlayer(null)

    try {
      const result = await onSubmit({
        displayName: trimmedDisplayName,
        email: email.trim(),
        username: username.trim(),
        password,
      })
      switch (result.status) {
        case 'entered':
          onEntered?.(result.leagueId)
          return
        case 'invalid_input':
          setFieldErrors({ [result.field]: result.message })
          return
        case 'duplicate_email':
          setFieldErrors({ email: result.message })
          return
        case 'duplicate_username':
          setFieldErrors({ username: result.message })
          return
        case 'used':
          setViewState({
            status: 'used',
            leagueName: result.leagueName,
            ownerName: result.ownerName,
          })
          return
        case 'not_found':
          setViewState({ status: 'not_found' })
          return
        case 'already_player':
          setAlreadyPlayer({
            leagueId: result.leagueId,
            leagueName: result.leagueName,
          })
          return
        default: {
          const exhaustive: never = result
          throw new Error(`Unhandled invite status: ${String(exhaustive)}`)
        }
      }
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
            <Link2 className="size-5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="text-muted-foreground text-sm">{viewState.ownerName} invited you to</p>
            <p className="text-foreground truncate font-semibold">{viewState.leagueName}</p>
          </div>
        </div>

        <h1 className="text-foreground text-2xl leading-tight font-black tracking-tight uppercase sm:text-3xl">
          Claim your Player in {viewState.leagueName}
        </h1>
        <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
          Set up your sign-in credentials to join as{' '}
          <span className="text-foreground font-medium">
            {trimmedDisplayName || viewState.displayName}
          </span>
          .
        </p>

        <form className="mt-7 space-y-5" onSubmit={handleSubmit} noValidate>
          <Field name="displayName" invalid={fieldErrors.displayName ? true : undefined}>
            <FieldLabel className="text-foreground block text-sm font-medium">
              Display name
            </FieldLabel>
            <Input
              value={displayName}
              onValueChange={(value) => {
                setDisplayName(value)
                clearFieldError('displayName')
              }}
              required
              maxLength={60}
              autoComplete="name"
              autoFocus
              className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring mt-2 h-12 w-full border px-4 text-base outline-none focus-visible:ring-2"
            />
            <FieldDescription className="text-muted-foreground mt-2 text-xs leading-relaxed">
              Shown on the League leaderboard and Pick History.
            </FieldDescription>
            {fieldErrors.displayName && (
              <FieldError match className="text-destructive mt-2 text-sm font-medium">
                {fieldErrors.displayName}
              </FieldError>
            )}
          </Field>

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

          {alreadyPlayer && (
            <div
              role="alert"
              className="border-destructive/40 bg-destructive/10 text-foreground border p-3 text-sm"
            >
              This browser already belongs to a Player in {alreadyPlayer.leagueName}.{' '}
              <a href="/" className="font-semibold underline underline-offset-4">
                Open your League
              </a>
            </div>
          )}

          {discordError && (
            <div
              role="alert"
              className="border-destructive/40 bg-destructive/10 text-destructive border p-3 text-sm font-medium"
            >
              {discordError}
            </div>
          )}

          <Button
            type="submit"
            disabled={submitting || discordPending}
            focusableWhenDisabled
            className="bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:outline-ring flex h-12 w-full items-center justify-center gap-2 px-5 text-sm font-semibold tracking-wide uppercase transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 data-disabled:opacity-60"
          >
            <span>{submitting ? 'Claiming…' : 'Claim & Enter League'}</span>
            <ArrowRight className="size-4" aria-hidden="true" />
          </Button>
        </form>

        {onContinueWithDiscord && (
          <>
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
              <span>
                {discordPending ? 'Redirecting to Discord…' : 'Continue with Discord'}
              </span>
            </Button>
          </>
        )}

        <p className="text-muted-foreground mt-5 text-center text-xs leading-relaxed">
          Already claimed your Player?{' '}
          <Link to="/login" className="text-foreground font-semibold underline underline-offset-4">
            Sign in
          </Link>
        </p>
      </section>
    </main>
  )
}
