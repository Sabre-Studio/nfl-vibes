import type { Client, Transaction } from '@libsql/client'

import { loadAdminSession } from './admin-picks'
import type { AuthInstance } from './auth'
import type { SessionAuthArg } from './auth-session'
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './claim-user'
import { generateRandomSecret, sha256Hex } from './invite-token'
import { errorMatches, MAX_BUSY_RETRIES } from './pick-write-utils'
import deleteVerificationById from './queries/delete-verification-by-id.sql'
import getClaimedUserById from './queries/get-claimed-user-by-id.sql'
import getVerificationByIdentifier from './queries/get-verification-by-identifier.sql'
import insertCredentialAccount from './queries/insert-credential-account.sql'
import insertVerification from './queries/insert-verification.sql'
import listClaimedUsers from './queries/list-claimed-users.sql'
import updateCredentialAccountPassword from './queries/update-credential-account-password.sql'

export const PASSWORD_RESET_TTL_SECONDS = 3600
const PASSWORD_RESET_IDENTIFIER_PREFIX = 'admin-password-reset:'

export type ClaimedAdminUser = {
  id: string
  displayName: string
  email: string | null
  username: string | null
}

export type ListClaimedUsersResult =
  | { status: 'unauthorized' }
  | {
      status: 'ok'
      users: Array<ClaimedAdminUser>
    }

export type GeneratePasswordResetLinkResult =
  | { status: 'unauthorized' }
  | { status: 'not_found' }
  | { status: 'unclaimed' }
  | { status: 'no_identifier'; message: string }
  | {
      status: 'ok'
      resetPath: string
      resetUrl: string
      expiresAt: number
      targetUser: ClaimedAdminUser
    }

export type InspectPasswordResetTokenResult =
  | {
      status: 'valid'
      user: ClaimedAdminUser
      expiresAt: number
    }
  | { status: 'expired' }
  | { status: 'invalid' }

export type RedeemPasswordResetTokenResult =
  | {
      status: 'ok'
      userId: string
      email: string | null
      username: string | null
    }
  | { status: 'invalid_password'; message: string }
  | { status: 'expired' }
  | { status: 'invalid' }

async function buildResetIdentifier(rawToken: string): Promise<string> {
  return `${PASSWORD_RESET_IDENTIFIER_PREFIX}${await sha256Hex(rawToken)}`
}

export async function listClaimedUsersForAdmin(
  db: Client,
  authInput: SessionAuthArg,
): Promise<ListClaimedUsersResult> {
  const session = await loadAdminSession(db, authInput)
  if (session.status === 'unauthorized') {
    return { status: 'unauthorized' }
  }

  const rows = await listClaimedUsers.run(db)
  return {
    status: 'ok',
    users: rows.map((row) => ({
      id: row.id,
      displayName: row.display_name,
      email: row.email,
      username: row.username,
    })),
  }
}

export async function generateAdminPasswordResetLink(
  db: Client,
  authInput: SessionAuthArg,
  input: {
    targetUserId: string
    origin: string
    now?: number
  },
): Promise<GeneratePasswordResetLinkResult> {
  const session = await loadAdminSession(db, authInput)
  if (session.status === 'unauthorized') {
    return { status: 'unauthorized' }
  }

  const target = await getClaimedUserById.run(db, { user_id: input.targetUserId })
  if (!target) {
    return { status: 'not_found' }
  }
  if (!target.is_claimed) {
    return { status: 'unclaimed' }
  }
  if (!target.email && !target.username) {
    return {
      status: 'no_identifier',
      message:
        'This User has no email or Username on file, so a password reset link cannot be used to sign in.',
    }
  }

  const rawToken = generateRandomSecret(32)
  const identifier = await buildResetIdentifier(rawToken)
  const nowSeconds = input.now ?? Math.floor(Date.now() / 1000)
  const expiresAt = nowSeconds + PASSWORD_RESET_TTL_SECONDS

  await insertVerification.run(db, {
    id: crypto.randomUUID(),
    identifier,
    value: target.id,
    expires_at: expiresAt,
    created_at: nowSeconds,
    updated_at: nowSeconds,
  })

  const normalizedOrigin = input.origin.replace(/\/+$/, '')
  const resetPath = `/reset-password/${rawToken}`

  return {
    status: 'ok',
    resetPath,
    resetUrl: `${normalizedOrigin}${resetPath}`,
    expiresAt,
    targetUser: {
      id: target.id,
      displayName: target.display_name,
      email: target.email,
      username: target.username,
    },
  }
}

export async function inspectPasswordResetToken(
  db: Client,
  rawToken: string,
  options: { now?: number } = {},
): Promise<InspectPasswordResetTokenResult> {
  if (!rawToken || !rawToken.trim()) {
    return { status: 'invalid' }
  }

  const identifier = await buildResetIdentifier(rawToken)
  const verification = await getVerificationByIdentifier.run(db, { identifier })
  if (!verification) {
    return { status: 'invalid' }
  }

  const nowSeconds = options.now ?? Math.floor(Date.now() / 1000)
  if (verification.expires_at <= nowSeconds) {
    return { status: 'expired' }
  }

  const user = await getClaimedUserById.run(db, { user_id: verification.value })
  if (!user || !user.is_claimed) {
    return { status: 'invalid' }
  }

  return {
    status: 'valid',
    user: {
      id: user.id,
      displayName: user.display_name,
      email: user.email,
      username: user.username,
    },
    expiresAt: verification.expires_at,
  }
}

export async function redeemPasswordResetToken(
  db: Client,
  input: {
    rawToken: string
    newPassword: string
    now?: number
    authInstance?: AuthInstance
  },
): Promise<RedeemPasswordResetTokenResult> {
  if (input.newPassword.length < MIN_PASSWORD_LENGTH) {
    return {
      status: 'invalid_password',
      message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
    }
  }
  if (input.newPassword.length > MAX_PASSWORD_LENGTH) {
    return {
      status: 'invalid_password',
      message: `Password must be ${MAX_PASSWORD_LENGTH} characters or fewer.`,
    }
  }
  if (!input.rawToken || !input.rawToken.trim()) {
    return { status: 'invalid' }
  }

  const authInstance = input.authInstance ?? (await import('./auth')).auth
  const ctx = await authInstance.$context
  const passwordHash = await ctx.password.hash(input.newPassword)

  const identifier = await buildResetIdentifier(input.rawToken)
  const nowSeconds = input.now ?? Math.floor(Date.now() / 1000)

  for (let attempt = 0; attempt <= MAX_BUSY_RETRIES; attempt++) {
    let tx: Transaction | null = null
    try {
      tx = await db.transaction('write')

      const verification = await getVerificationByIdentifier.run(tx, { identifier })
      if (!verification) {
        await tx.rollback()
        return { status: 'invalid' }
      }

      if (verification.expires_at <= nowSeconds) {
        await deleteVerificationById.run(tx, { id: verification.id })
        await tx.commit()
        return { status: 'expired' }
      }

      const deleted = await deleteVerificationById.run(tx, { id: verification.id })
      if (!deleted) {
        await tx.rollback()
        return { status: 'invalid' }
      }

      const user = await getClaimedUserById.run(tx, { user_id: verification.value })
      if (!user || !user.is_claimed) {
        await tx.rollback()
        return { status: 'invalid' }
      }

      const updatedAccounts = await updateCredentialAccountPassword.run(tx, {
        password: passwordHash,
        updated_at: nowSeconds,
        user_id: user.id,
      })

      if (updatedAccounts.length === 0) {
        await insertCredentialAccount.run(tx, {
          id: crypto.randomUUID(),
          account_id: user.id,
          user_id: user.id,
          password: passwordHash,
        })
      }

      await tx.commit()

      return {
        status: 'ok',
        userId: user.id,
        email: user.email,
        username: user.username,
      }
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
      throw error
    }
  }

  return { status: 'invalid' }
}
