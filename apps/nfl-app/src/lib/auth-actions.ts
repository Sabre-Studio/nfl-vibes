import type { Client } from '@libsql/client'

import type { AuthInstance } from './auth'
import {
  buildLoginRedirectTarget,
  classifySignInIdentifier,
  sanitizeRedirectPath,
  type SignInIdentifier,
} from './auth-helpers'
import {
  LEGACY_AUTH_COOKIE_NAME,
  normalizeSessionAuthInput,
  readCookieFromHeaders,
  resolveAuthSession,
  type AuthMethod,
  type SessionAuthArg,
} from './auth-session'
import { sha256Hex } from './invite-token'
import deleteLegacySession from './queries/delete-legacy-session.sql'

export {
  buildLoginRedirectTarget,
  classifySignInIdentifier,
  sanitizeRedirectPath,
  type SignInIdentifier,
}

export type SignInWithIdentifierResult =
  | {
      status: 'authenticated'
      cookieHeader: string
      user: {
        id: string
        displayName: string
        username: string | null
      }
    }
  | {
      status: 'invalid_credentials'
      message: string
    }

export type NavSessionStatus = {
  isAuthenticated: boolean
  isAdmin: boolean
  authMethod: AuthMethod | null
  displayName: string | null
}

export type SignOutResult = {
  status: 'signed_out'
  revokedBetterAuth: boolean
  revokedLegacySession: boolean
  clearedLegacyCookie: boolean
}

const GENERIC_SIGN_IN_ERROR = 'Invalid email, username, or password.'

function extractCookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((part) => part.split(';')[0]!)
    .filter(Boolean)
    .join('; ')
}

export async function signInWithIdentifier(
  authInstance: AuthInstance,
  input: {
    identifier: string
    password: string
    headers?: Headers
  },
): Promise<SignInWithIdentifierResult> {
  const classified = classifySignInIdentifier(input.identifier)
  if (!classified || !input.password) {
    return { status: 'invalid_credentials', message: GENERIC_SIGN_IN_ERROR }
  }

  let response: Response
  try {
    response =
      classified.kind === 'email'
        ? await authInstance.api.signInEmail({
            body: { email: classified.email, password: input.password },
            headers: input.headers,
            asResponse: true,
          })
        : await authInstance.api.signInUsername({
            body: { username: classified.username, password: input.password },
            headers: input.headers,
            asResponse: true,
          })
  } catch {
    return { status: 'invalid_credentials', message: GENERIC_SIGN_IN_ERROR }
  }

  if (!response.ok) {
    return { status: 'invalid_credentials', message: GENERIC_SIGN_IN_ERROR }
  }

  const cookieHeader = extractCookieHeader(response)
  const payload = (await response.json()) as {
    user?: {
      id?: string
      name?: string
      username?: string | null
    }
  }

  if (!payload.user?.id) {
    return { status: 'invalid_credentials', message: GENERIC_SIGN_IN_ERROR }
  }

  return {
    status: 'authenticated',
    cookieHeader,
    user: {
      id: payload.user.id,
      displayName: payload.user.name ?? '',
      username: payload.user.username ?? null,
    },
  }
}

export async function loadNavSessionStatus(
  db: Client,
  rawInput: SessionAuthArg,
): Promise<NavSessionStatus> {
  const resolved = await resolveAuthSession(db, rawInput)
  if (resolved.status === 'unauthenticated') {
    return {
      isAuthenticated: false,
      isAdmin: false,
      authMethod: null,
      displayName: null,
    }
  }

  return {
    isAuthenticated: true,
    isAdmin: resolved.user.isAdmin,
    authMethod: resolved.authMethod,
    displayName: resolved.user.displayName,
  }
}

export async function signOutUser(
  db: Client,
  rawInput: SessionAuthArg,
  options?: {
    clearLegacyCookie?: () => void
  },
): Promise<SignOutResult> {
  const input = normalizeSessionAuthInput(rawInput)
  let revokedBetterAuth = false

  if (input.headers) {
    const authInstance = input.authInstance ?? (await import('./auth')).auth
    try {
      const existing = await authInstance.api.getSession({ headers: input.headers })
      if (existing?.session) {
        await authInstance.api.signOut({ headers: input.headers })
        revokedBetterAuth = true
      }
    } catch {
      // Best-effort revocation; still clear legacy session if present.
    }
  }

  let revokedLegacySession = false
  let clearedLegacyCookie = false
  const legacyCookie =
    input.authCookie ?? readCookieFromHeaders(input.headers, LEGACY_AUTH_COOKIE_NAME)

  if (legacyCookie) {
    const authHash = await sha256Hex(legacyCookie)
    const deleted = await deleteLegacySession.run(db, { auth_token_hash: authHash })
    revokedLegacySession = Array.isArray(deleted) ? deleted.length > 0 : deleted !== null
    options?.clearLegacyCookie?.()
    clearedLegacyCookie = true
  }

  return {
    status: 'signed_out',
    revokedBetterAuth,
    revokedLegacySession,
    clearedLegacyCookie,
  }
}
