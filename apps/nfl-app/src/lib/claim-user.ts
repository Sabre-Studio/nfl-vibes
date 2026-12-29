import type { Client, Transaction } from '@libsql/client'

import type { AuthInstance } from './auth'
import clearUserInviteTokens from './queries/clear-user-invite-tokens.sql'
import deleteUserLegacySessions from './queries/delete-user-legacy-sessions.sql'
import findUserByEmail from './queries/find-user-by-email.sql'
import findUserByUsername from './queries/find-user-by-username.sql'
import getUserClaimState from './queries/get-user-claim-state.sql'
import insertCredentialAccount from './queries/insert-credential-account.sql'
import updateUserClaimCredentials from './queries/update-user-claim-credentials.sql'

export const MAX_DISPLAY_NAME_LENGTH = 60
export const MIN_USERNAME_LENGTH = 3
export const MAX_USERNAME_LENGTH = 30
export const MIN_PASSWORD_LENGTH = 8
export const MAX_PASSWORD_LENGTH = 128

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const USERNAME_PATTERN = /^[a-zA-Z0-9_.]+$/
const MAX_EMAIL_LENGTH = 254
const MAX_BUSY_RETRIES = 6

export type ClaimField = 'displayName' | 'email' | 'username' | 'password'

export type ValidateClaimInputResult =
  | {
      ok: true
      email: string
      username: string
      displayUsername: string
      password: string
      displayName?: string
    }
  | {
      ok: false
      field: ClaimField
      message: string
    }

export type ClaimUserInput = {
  userId: string
  email: string
  username: string
  password: string
  displayName?: string
  headers?: Headers
  clearLegacyCookie?: () => void
  /**
   * Optional transactional guard called inside the SQLite write transaction before
   * updating the user. If it returns `{ ok: false, failure }`, the transaction rolls back
   * and `claimUserCredentials` returns `{ status: 'guard_failed', failure }`.
   */
  verifyInTransaction?: <TFailure>(
    tx: Transaction,
  ) => Promise<{ ok: true } | { ok: false; failure: TFailure }>
}

export type ClaimUserResult<TFailure = never> =
  | {
      status: 'claimed'
      userId: string
      email: string
      username: string
      displayName: string
      sessionCookieHeader: string
      setCookieHeaders: string[]
    }
  | {
      status: 'invalid_input'
      field: ClaimField
      message: string
    }
  | {
      status: 'duplicate_email'
      message: string
    }
  | {
      status: 'duplicate_username'
      message: string
    }
  | {
      status: 'already_claimed'
      message: string
    }
  | {
      status: 'user_not_found'
    }
  | {
      status: 'guard_failed'
      failure: TFailure
    }

export function validateClaimInput(input: {
  email: string
  username: string
  password: string
  displayName?: string
}): ValidateClaimInputResult {
  let normalizedDisplayName: string | undefined
  if (input.displayName !== undefined) {
    const trimmedName = input.displayName.trim()
    if (trimmedName.length === 0) {
      return { ok: false, field: 'displayName', message: 'Enter a display name.' }
    }
    if (trimmedName.length > MAX_DISPLAY_NAME_LENGTH) {
      return {
        ok: false,
        field: 'displayName',
        message: `Display name must be ${MAX_DISPLAY_NAME_LENGTH} characters or fewer.`,
      }
    }
    normalizedDisplayName = trimmedName
  }

  const normalizedEmail = input.email.trim().toLowerCase()
  if (
    normalizedEmail.length === 0 ||
    normalizedEmail.length > MAX_EMAIL_LENGTH ||
    !EMAIL_PATTERN.test(normalizedEmail)
  ) {
    return { ok: false, field: 'email', message: 'Enter a valid email address.' }
  }

  const trimmedUsername = input.username.trim()
  if (
    trimmedUsername.length < MIN_USERNAME_LENGTH ||
    trimmedUsername.length > MAX_USERNAME_LENGTH
  ) {
    return {
      ok: false,
      field: 'username',
      message: `Username must be ${MIN_USERNAME_LENGTH}–${MAX_USERNAME_LENGTH} characters.`,
    }
  }
  if (!USERNAME_PATTERN.test(trimmedUsername)) {
    return {
      ok: false,
      field: 'username',
      message: 'Username may only contain letters, numbers, underscores, and periods.',
    }
  }

  if (input.password.length < MIN_PASSWORD_LENGTH) {
    return {
      ok: false,
      field: 'password',
      message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
    }
  }
  if (input.password.length > MAX_PASSWORD_LENGTH) {
    return {
      ok: false,
      field: 'password',
      message: `Password must be ${MAX_PASSWORD_LENGTH} characters or fewer.`,
    }
  }

  return {
    ok: true,
    email: normalizedEmail,
    username: trimmedUsername.toLowerCase(),
    displayUsername: trimmedUsername,
    password: input.password,
    ...(normalizedDisplayName !== undefined ? { displayName: normalizedDisplayName } : {}),
  }
}

function errorMatches(error: unknown, pattern: RegExp): boolean {
  let current: unknown = error
  while (current instanceof Error) {
    if (pattern.test(current.message)) return true
    current = (current as Error & { cause?: unknown }).cause
  }
  return false
}

export async function claimUserCredentials<TFailure = never>(
  db: Client,
  authInstance: AuthInstance,
  input: Omit<ClaimUserInput, 'verifyInTransaction'> & {
    verifyInTransaction?: (
      tx: Transaction,
    ) => Promise<{ ok: true } | { ok: false; failure: TFailure }>
  },
): Promise<ClaimUserResult<TFailure>> {
  const validated = validateClaimInput({
    email: input.email,
    username: input.username,
    password: input.password,
    displayName: input.displayName,
  })
  if (!validated.ok) {
    return {
      status: 'invalid_input',
      field: validated.field,
      message: validated.message,
    }
  }

  const ctx = await authInstance.$context
  const passwordHash = await ctx.password.hash(validated.password)

  let finalDisplayName = validated.displayName ?? ''

  for (let attempt = 0; attempt <= MAX_BUSY_RETRIES; attempt++) {
    let tx: Transaction | null = null
    try {
      tx = await db.transaction('write')

      if (input.verifyInTransaction) {
        const guard = await input.verifyInTransaction(tx)
        if (!guard.ok) {
          await tx.rollback()
          return { status: 'guard_failed', failure: guard.failure }
        }
      }

      const userState = await getUserClaimState.run(tx, { user_id: input.userId })
      if (!userState) {
        await tx.rollback()
        return { status: 'user_not_found' }
      }
      if (userState.is_claimed) {
        await tx.rollback()
        return {
          status: 'already_claimed',
          message: 'This account has already been claimed. Sign in instead.',
        }
      }

      const emailTaken = await findUserByEmail.run(tx, {
        email: validated.email,
        exclude_user_id: input.userId,
      })
      if (emailTaken) {
        await tx.rollback()
        return {
          status: 'duplicate_email',
          message: 'That email address is already in use.',
        }
      }

      const usernameTaken = await findUserByUsername.run(tx, {
        username: validated.username,
        exclude_user_id: input.userId,
      })
      if (usernameTaken) {
        await tx.rollback()
        return {
          status: 'duplicate_username',
          message: 'That username is already taken.',
        }
      }

      finalDisplayName = validated.displayName ?? userState.display_name

      await updateUserClaimCredentials.run(tx, {
        email: validated.email,
        username: validated.username,
        display_username: validated.displayUsername,
        display_name: finalDisplayName,
        user_id: input.userId,
      })

      await insertCredentialAccount.run(tx, {
        id: crypto.randomUUID(),
        account_id: input.userId,
        user_id: input.userId,
        password: passwordHash,
      })

      await clearUserInviteTokens.run(tx, { user_id: input.userId })
      await deleteUserLegacySessions.run(tx, { user_id: input.userId })

      await tx.commit()
      break
    } catch (error) {
      if (tx && !tx.closed) {
        await tx.rollback().catch(() => {})
      }
      if (
        errorMatches(
          error,
          /SQLITE_BUSY|database is locked|cannot start a transaction within a transaction/i,
        ) &&
        attempt < MAX_BUSY_RETRIES
      ) {
        await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)))
        continue
      }
      if (errorMatches(error, /user\.email|user_email_unique/i)) {
        return {
          status: 'duplicate_email',
          message: 'That email address is already in use.',
        }
      }
      if (errorMatches(error, /user\.username|user_username_unique/i)) {
        return {
          status: 'duplicate_username',
          message: 'That username is already taken.',
        }
      }
      throw error
    }
  }

  const signInResult = await authInstance.api.signInEmail({
    body: { email: validated.email, password: validated.password },
    headers: input.headers,
    returnHeaders: true,
  })

  const setCookieHeaders = signInResult.headers.getSetCookie()
  const sessionCookieHeader = setCookieHeaders
    .map((part) => part.split(';')[0]!)
    .filter(Boolean)
    .join('; ')

  input.clearLegacyCookie?.()

  return {
    status: 'claimed',
    userId: input.userId,
    email: validated.email,
    username: validated.username,
    displayName: finalDisplayName,
    sessionCookieHeader,
    setCookieHeaders,
  }
}
