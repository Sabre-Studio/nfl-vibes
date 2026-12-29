import type { Client } from '@libsql/client'

import type { AuthInstance } from './auth'
import {
  normalizeSessionAuthInput,
  resolveAuthSession,
  type SessionAuthArg,
} from './auth-session'
import { claimUserCredentials } from './claim-user'

export type InAppClaimState =
  | {
      status: 'eligible'
      user: {
        id: string
        displayName: string
        isAdmin: boolean
      }
    }
  | { status: 'already_claimed' }
  | { status: 'unauthenticated' }

export type ClaimInAppInput = {
  email: string
  username: string
  password: string
  authInstance?: AuthInstance
  clearLegacyCookie?: () => void
}

export type ClaimInAppResult =
  | {
      status: 'claimed'
      userId: string
      displayName: string
      email: string
      username: string
      headers: Headers
      sessionCookieHeader: string
      setCookieHeaders: string[]
    }
  | { status: 'invalid_email'; message: string }
  | { status: 'invalid_username'; message: string }
  | { status: 'invalid_password'; message: string }
  | { status: 'email_taken'; message: string }
  | { status: 'username_taken'; message: string }
  | { status: 'already_claimed'; message: string }
  | { status: 'unauthenticated'; message: string }

export async function loadInAppClaimState(
  db: Client,
  authInput: SessionAuthArg,
): Promise<InAppClaimState> {
  const resolved = await resolveAuthSession(db, authInput)
  if (resolved.status === 'unauthenticated') {
    return { status: 'unauthenticated' }
  }
  if (resolved.authMethod === 'better-auth') {
    return { status: 'already_claimed' }
  }
  return {
    status: 'eligible',
    user: {
      id: resolved.user.id,
      displayName: resolved.user.displayName,
      isAdmin: resolved.user.isAdmin,
    },
  }
}

export async function claimInAppWithCredentials(
  db: Client,
  authInput: SessionAuthArg,
  input: ClaimInAppInput,
): Promise<ClaimInAppResult> {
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
      message: 'You must be signed in to claim your account.',
    }
  }
  if (resolved.authMethod === 'better-auth') {
    return {
      status: 'already_claimed',
      message: 'This account has already been claimed.',
    }
  }

  const result = await claimUserCredentials(db, authInstance, {
    userId: resolved.user.id,
    email: input.email,
    username: input.username,
    password: input.password,
    displayName: undefined,
    headers: normalized.headers,
    clearLegacyCookie: input.clearLegacyCookie,
  })

  switch (result.status) {
    case 'claimed': {
      const headers = new Headers()
      for (const cookie of result.setCookieHeaders) {
        headers.append('set-cookie', cookie)
      }
      return {
        status: 'claimed',
        userId: result.userId,
        displayName: result.displayName,
        email: result.email,
        username: result.username,
        headers,
        sessionCookieHeader: result.sessionCookieHeader,
        setCookieHeaders: result.setCookieHeaders,
      }
    }
    case 'invalid_input': {
      switch (result.field) {
        case 'email':
          return { status: 'invalid_email', message: result.message }
        case 'username':
          return { status: 'invalid_username', message: result.message }
        case 'password':
          return { status: 'invalid_password', message: result.message }
        case 'displayName':
          return { status: 'invalid_email', message: result.message }
      }
    }
    case 'duplicate_email':
      return { status: 'email_taken', message: result.message }
    case 'duplicate_username':
      return { status: 'username_taken', message: result.message }
    case 'already_claimed':
      return { status: 'already_claimed', message: result.message }
    case 'user_not_found':
      return {
        status: 'unauthenticated',
        message: 'You must be signed in to claim your account.',
      }
    case 'guard_failed': {
      const exhaustive: never = result.failure
      throw new Error(`Unexpected guard failure: ${String(exhaustive)}`)
    }
  }
}
