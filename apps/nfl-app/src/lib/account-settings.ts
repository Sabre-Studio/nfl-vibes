import type { Client, Transaction } from '@libsql/client'

import type { AuthInstance } from './auth'
import {
  normalizeSessionAuthInput,
  resolveAuthSession,
  type SessionAuthArg,
} from './auth-session'
import {
  MAX_PASSWORD_LENGTH,
  MAX_USERNAME_LENGTH,
  MIN_PASSWORD_LENGTH,
  MIN_USERNAME_LENGTH,
} from './claim-user'
import findUserByEmail from './queries/find-user-by-email.sql'
import findUserByUsername from './queries/find-user-by-username.sql'
import getAccountSettingsUser from './queries/get-account-settings-user.sql'
import insertCredentialAccount from './queries/insert-credential-account.sql'
import listUserAccounts from './queries/list-user-accounts.sql'
import updateUserCredentialFallback from './queries/update-user-credential-fallback.sql'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const USERNAME_PATTERN = /^[a-zA-Z0-9_.]+$/
const MAX_EMAIL_LENGTH = 254
const MAX_BUSY_RETRIES = 6

export type AccountSettingsUser = {
  id: string
  displayName: string
  email: string | null
  username: string | null
  displayUsername: string | null
  isAdmin: boolean
}

export type AccountSettingsProviders = {
  hasPassword: boolean
  hasDiscord: boolean
  discordAccountId: string | null
}

export type LoadAccountSettingsResult =
  | { status: 'unauthenticated' }
  | { status: 'unclaimed' }
  | {
      status: 'ok'
      user: AccountSettingsUser
      providers: AccountSettingsProviders
    }

export type AddCredentialFallbackInput = {
  username: string
  password: string
  email?: string
  authInstance?: AuthInstance
}

export type AddCredentialFallbackResult =
  | {
      status: 'ok'
      userId: string
      username: string
      displayUsername: string
      email: string
    }
  | { status: 'unauthenticated'; message: string }
  | { status: 'unclaimed'; message: string }
  | { status: 'already_has_password'; message: string }
  | { status: 'invalid_username'; message: string }
  | { status: 'invalid_password'; message: string }
  | { status: 'invalid_email'; message: string }
  | { status: 'username_taken'; message: string }
  | { status: 'email_taken'; message: string }

function errorMatches(error: unknown, pattern: RegExp): boolean {
  let current: unknown = error
  while (current instanceof Error) {
    if (pattern.test(current.message)) return true
    current = (current as Error & { cause?: unknown }).cause
  }
  return false
}

export async function loadAccountSettings(
  db: Client,
  authInput: SessionAuthArg,
): Promise<LoadAccountSettingsResult> {
  const resolved = await resolveAuthSession(db, authInput)
  if (resolved.status === 'unauthenticated') {
    return { status: 'unauthenticated' }
  }
  if (resolved.authMethod === 'legacy') {
    return { status: 'unclaimed' }
  }

  const userRow = await getAccountSettingsUser.run(db, { user_id: resolved.user.id })
  if (!userRow) {
    return { status: 'unauthenticated' }
  }

  const accounts = await listUserAccounts.run(db, { user_id: resolved.user.id })
  let hasPassword = false
  let hasDiscord = false
  let discordAccountId: string | null = null

  for (const account of accounts) {
    if (account.provider_id === 'credential') {
      hasPassword = true
    } else if (account.provider_id === 'discord') {
      hasDiscord = true
      if (discordAccountId === null) {
        discordAccountId = account.account_id
      }
    }
  }

  return {
    status: 'ok',
    user: {
      id: userRow.id,
      displayName: userRow.display_name,
      email: userRow.email,
      username: userRow.username,
      displayUsername: userRow.display_username,
      isAdmin: Boolean(userRow.is_admin),
    },
    providers: {
      hasPassword,
      hasDiscord,
      discordAccountId,
    },
  }
}

export async function addCredentialFallback(
  db: Client,
  authInput: SessionAuthArg,
  input: AddCredentialFallbackInput,
): Promise<AddCredentialFallbackResult> {
  const normalized = normalizeSessionAuthInput(authInput)
  const authInstance =
    input.authInstance ?? normalized.authInstance ?? (await import('./auth')).auth

  const resolved = await resolveAuthSession(db, {
    ...normalized,
    authInstance,
  })
  if (resolved.status === 'unauthenticated') {
    return {
      status: 'unauthenticated',
      message: 'You must be signed in to update your account settings.',
    }
  }
  if (resolved.authMethod === 'legacy') {
    return {
      status: 'unclaimed',
      message: 'Finish setting up your sign-in on the claim page first.',
    }
  }

  const userId = resolved.user.id
  const initialUser = await getAccountSettingsUser.run(db, { user_id: userId })
  if (!initialUser) {
    return {
      status: 'unauthenticated',
      message: 'You must be signed in to update your account settings.',
    }
  }

  const initialAccounts = await listUserAccounts.run(db, { user_id: userId })
  if (initialAccounts.some((a) => a.provider_id === 'credential')) {
    return {
      status: 'already_has_password',
      message: 'A username and password are already configured for this account.',
    }
  }

  const trimmedUsername = input.username.trim()
  if (
    trimmedUsername.length < MIN_USERNAME_LENGTH ||
    trimmedUsername.length > MAX_USERNAME_LENGTH
  ) {
    return {
      status: 'invalid_username',
      message: `Username must be ${MIN_USERNAME_LENGTH}–${MAX_USERNAME_LENGTH} characters.`,
    }
  }
  if (!USERNAME_PATTERN.test(trimmedUsername)) {
    return {
      status: 'invalid_username',
      message: 'Username may only contain letters, numbers, underscores, and periods.',
    }
  }
  const normalizedUsername = trimmedUsername.toLowerCase()

  if (input.password.length < MIN_PASSWORD_LENGTH) {
    return {
      status: 'invalid_password',
      message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
    }
  }
  if (input.password.length > MAX_PASSWORD_LENGTH) {
    return {
      status: 'invalid_password',
      message: `Password must be ${MAX_PASSWORD_LENGTH} characters or fewer.`,
    }
  }

  let validatedNewEmail: string | null = null
  if (initialUser.email === null) {
    const candidateEmail = (input.email ?? '').trim().toLowerCase()
    if (
      candidateEmail.length === 0 ||
      candidateEmail.length > MAX_EMAIL_LENGTH ||
      !EMAIL_PATTERN.test(candidateEmail)
    ) {
      return {
        status: 'invalid_email',
        message: 'Enter a valid email address.',
      }
    }
    validatedNewEmail = candidateEmail
  }

  const ctx = await authInstance.$context
  const passwordHash = await ctx.password.hash(input.password)

  let finalEmail = initialUser.email ?? validatedNewEmail ?? ''

  for (let attempt = 0; attempt <= MAX_BUSY_RETRIES; attempt++) {
    let tx: Transaction | null = null
    try {
      tx = await db.transaction('write')

      const currentUser = await getAccountSettingsUser.run(tx, { user_id: userId })
      if (!currentUser) {
        await tx.rollback()
        return {
          status: 'unauthenticated',
          message: 'You must be signed in to update your account settings.',
        }
      }

      const currentAccounts = await listUserAccounts.run(tx, { user_id: userId })
      if (currentAccounts.some((a) => a.provider_id === 'credential')) {
        await tx.rollback()
        return {
          status: 'already_has_password',
          message: 'A username and password are already configured for this account.',
        }
      }

      const usernameTaken = await findUserByUsername.run(tx, {
        username: normalizedUsername,
        exclude_user_id: userId,
      })
      if (usernameTaken) {
        await tx.rollback()
        return {
          status: 'username_taken',
          message: 'That username is already taken.',
        }
      }

      let emailToWrite: string | null = null
      if (currentUser.email === null) {
        if (!validatedNewEmail) {
          await tx.rollback()
          return {
            status: 'invalid_email',
            message: 'Enter a valid email address.',
          }
        }
        const emailTaken = await findUserByEmail.run(tx, {
          email: validatedNewEmail,
          exclude_user_id: userId,
        })
        if (emailTaken) {
          await tx.rollback()
          return {
            status: 'email_taken',
            message: 'That email address is already in use.',
          }
        }
        emailToWrite = validatedNewEmail
        finalEmail = validatedNewEmail
      } else {
        finalEmail = currentUser.email
      }

      await updateUserCredentialFallback.run(tx, {
        username: normalizedUsername,
        display_username: trimmedUsername,
        email: emailToWrite,
        user_id: userId,
      })

      await insertCredentialAccount.run(tx, {
        id: crypto.randomUUID(),
        account_id: userId,
        user_id: userId,
        password: passwordHash,
      })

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
          status: 'email_taken',
          message: 'That email address is already in use.',
        }
      }
      if (errorMatches(error, /user\.username|user_username_unique/i)) {
        return {
          status: 'username_taken',
          message: 'That username is already taken.',
        }
      }
      throw error
    }
  }

  return {
    status: 'ok',
    userId,
    username: normalizedUsername,
    displayUsername: trimmedUsername,
    email: finalEmail,
  }
}
