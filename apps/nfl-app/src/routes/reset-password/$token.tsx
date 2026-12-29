import { createFileRoute, Link } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { Button } from '@ui-sdk/react/button'
import { Field, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { AlertTriangle, ArrowRight, CheckCircle2, KeyRound, Trophy } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { z } from 'zod'

import {
  inspectPasswordResetToken,
  redeemPasswordResetToken,
  type InspectPasswordResetTokenResult,
} from '@/lib/admin-password-reset'
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '@/lib/claim-user'
import { db } from '@/lib/db'

const inspectPasswordResetServerFn = createServerFn({ method: 'GET' })
  .validator((input: { token: string }) => z.object({ token: z.string() }).parse(input))
  .handler(async ({ data }) => {
    return inspectPasswordResetToken(db, data.token)
  })

const redeemPasswordResetServerFn = createServerFn({ method: 'POST' })
  .validator((input: { token: string; newPassword: string }) =>
    z
      .object({
        token: z.string(),
        newPassword: z.string(),
      })
      .parse(input),
  )
  .handler(async ({ data }) => {
    return redeemPasswordResetToken(db, {
      rawToken: data.token,
      newPassword: data.newPassword,
    })
  })

export const Route = createFileRoute('/reset-password/$token')({
  loader: async ({ params }) => {
    return inspectPasswordResetServerFn({ data: { token: params.token } })
  },
  component: ResetPasswordRouteComponent,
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

function ResetPasswordRouteComponent() {
  const { token } = Route.useParams()
  const initialState = Route.useLoaderData()

  return <ResetPasswordCard key={token} token={token} initialState={initialState} />
}

function ResetPasswordCard({
  token,
  initialState,
}: {
  token: string
  initialState: InspectPasswordResetTokenResult
}) {
  const [tokenState, setTokenState] = useState<'valid' | 'expired' | 'invalid' | 'done'>(
    initialState.status,
  )
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const targetUser = initialState.status === 'valid' ? initialState.user : null

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return

    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      setErrorMessage(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`)
      return
    }
    if (newPassword.length > MAX_PASSWORD_LENGTH) {
      setErrorMessage(`Password must be ${MAX_PASSWORD_LENGTH} characters or fewer.`)
      return
    }
    if (newPassword !== confirmPassword) {
      setErrorMessage('Passwords do not match.')
      return
    }

    setSubmitting(true)
    setErrorMessage(null)

    try {
      const result = await redeemPasswordResetServerFn({
        data: { token, newPassword },
      })

      if (result.status === 'ok') {
        setTokenState('done')
      } else if (result.status === 'invalid_password') {
        setErrorMessage(result.message)
      } else if (result.status === 'expired') {
        setTokenState('expired')
      } else {
        setTokenState('invalid')
      }
    } catch {
      setErrorMessage('Unable to reset your password right now. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className="mx-auto flex min-h-[calc(100vh-4rem)] max-w-md flex-col px-5 py-8 sm:justify-center">
      <BrandMark />

      {tokenState === 'done' && (
        <section className="border-border bg-card text-card-foreground mt-8 border p-6 sm:p-8">
          <div className="mb-5 flex items-center gap-3">
            <span className="grid size-11 shrink-0 place-items-center bg-emerald-500/15 text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 className="size-5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <p className="text-muted-foreground font-mono text-xs font-semibold tracking-[0.16em] uppercase">
                Password updated
              </p>
              <h1 className="text-foreground text-2xl leading-tight font-black tracking-tight uppercase">
                Ready to sign in
              </h1>
            </div>
          </div>

          <p className="text-muted-foreground text-sm leading-relaxed">
            Your password has been updated. Sign in with your new password to return to your League.
          </p>

          <Link
            to="/login"
            className="bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:outline-ring mt-6 flex h-12 w-full items-center justify-center gap-2 px-5 text-sm font-semibold tracking-wide uppercase transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
          >
            <span>Go to Sign in</span>
            <ArrowRight className="size-4" aria-hidden="true" />
          </Link>
        </section>
      )}

      {(tokenState === 'expired' || tokenState === 'invalid') && (
        <section className="border-border bg-card text-card-foreground mt-8 border p-6 sm:p-8">
          <div className="mb-5 flex items-center gap-3">
            <span className="grid size-11 shrink-0 place-items-center bg-amber-500/15 text-amber-700 dark:text-amber-400">
              <AlertTriangle className="size-5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <p className="text-muted-foreground font-mono text-xs font-semibold tracking-[0.16em] uppercase">
                {tokenState === 'expired' ? 'Link expired' : 'Invalid link'}
              </p>
              <h1 className="text-foreground text-2xl leading-tight font-black tracking-tight uppercase">
                Reset unavailable
              </h1>
            </div>
          </div>

          <p className="text-muted-foreground text-sm leading-relaxed">
            This password reset link is invalid, expired, or has already been used. Ask your
            Administrator for a new password reset link.
          </p>

          <Link
            to="/login"
            className="border-border text-foreground hover:bg-muted focus-visible:outline-ring mt-6 flex h-12 w-full items-center justify-center gap-2 border px-5 text-sm font-semibold tracking-wide uppercase transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
          >
            <span>Back to Sign in</span>
            <ArrowRight className="size-4" aria-hidden="true" />
          </Link>
        </section>
      )}

      {tokenState === 'valid' && (
        <section className="border-border bg-card text-card-foreground mt-8 border p-6 sm:p-8">
          <div className="mb-6 flex items-center gap-3">
            <span className="bg-muted text-foreground grid size-11 shrink-0 place-items-center">
              <KeyRound className="size-5" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <p className="text-muted-foreground font-mono text-xs font-semibold tracking-[0.16em] uppercase">
                Password reset
              </p>
              <h1 className="text-foreground text-2xl leading-tight font-black tracking-tight uppercase sm:text-3xl">
                Choose a new password
              </h1>
            </div>
          </div>

          {targetUser && (
            <p className="text-muted-foreground mb-5 text-sm">
              Resetting password for{' '}
              <span className="text-foreground font-semibold">{targetUser.displayName}</span>
              {targetUser.username ? ` (@${targetUser.username})` : ''}.
            </p>
          )}

          <form className="space-y-5" onSubmit={handleSubmit} noValidate>
            <Field name="newPassword" invalid={errorMessage ? true : undefined}>
              <FieldLabel className="text-foreground block text-sm font-medium">
                New Password
              </FieldLabel>
              <Input
                type="password"
                value={newPassword}
                onValueChange={(value) => {
                  setNewPassword(value)
                  if (errorMessage) setErrorMessage(null)
                }}
                required
                minLength={MIN_PASSWORD_LENGTH}
                maxLength={MAX_PASSWORD_LENGTH}
                autoComplete="new-password"
                autoFocus
                className="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring mt-2 h-12 w-full border px-4 text-base outline-none focus-visible:ring-2"
              />
            </Field>

            <Field name="confirmPassword" invalid={errorMessage ? true : undefined}>
              <FieldLabel className="text-foreground block text-sm font-medium">
                Confirm Password
              </FieldLabel>
              <Input
                type="password"
                value={confirmPassword}
                onValueChange={(value) => {
                  setConfirmPassword(value)
                  if (errorMessage) setErrorMessage(null)
                }}
                required
                minLength={MIN_PASSWORD_LENGTH}
                maxLength={MAX_PASSWORD_LENGTH}
                autoComplete="new-password"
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
              disabled={submitting}
              focusableWhenDisabled
              className="bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:outline-ring flex h-12 w-full items-center justify-center gap-2 px-5 text-sm font-semibold tracking-wide uppercase transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 data-disabled:opacity-60"
            >
              <span>{submitting ? 'Updating password…' : 'Set new password'}</span>
              <ArrowRight className="size-4" aria-hidden="true" />
            </Button>
          </form>
        </section>
      )}
    </main>
  )
}
