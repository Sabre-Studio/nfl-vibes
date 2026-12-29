import type { Client } from '@libsql/client'

import type { AuthInstance } from './auth'
import { sha256Hex } from './invite-token'
import getLegacySessionUser from './queries/get-legacy-session-user.sql'

export const LEGACY_AUTH_COOKIE_NAME = 'nfl_vibes_auth'

export type AuthMethod = 'better-auth' | 'legacy'

export type SessionAuthInput = {
  headers?: Headers
  authCookie?: string
  authInstance?: AuthInstance
}

export type SessionAuthArg = string | SessionAuthInput | undefined

export type ResolvedAuthSession =
  | {
      status: 'authenticated'
      authMethod: AuthMethod
      user: {
        id: string
        displayName: string
        isAdmin: boolean
      }
    }
  | {
      status: 'unauthenticated'
    }

export function normalizeSessionAuthInput(input: SessionAuthArg): SessionAuthInput {
  if (typeof input === 'string') {
    return { authCookie: input }
  }
  return input ?? {}
}

export function readCookieFromHeaders(
  headers: Headers | undefined,
  name: string,
): string | undefined {
  const cookieHeader = headers?.get('cookie')
  if (!cookieHeader) return undefined

  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim()
    const eqIndex = trimmed.indexOf('=')
    if (eqIndex <= 0) continue
    const key = trimmed.slice(0, eqIndex).trim()
    if (key !== name) continue
    const rawValue = trimmed.slice(eqIndex + 1).trim()
    if (!rawValue) return undefined
    try {
      return decodeURIComponent(rawValue)
    } catch {
      return rawValue
    }
  }
  return undefined
}

export async function resolveAuthSession(
  db: Client,
  rawInput: SessionAuthArg,
): Promise<ResolvedAuthSession> {
  const input = normalizeSessionAuthInput(rawInput)

  if (input.headers) {
    const authInstance = input.authInstance ?? (await import('./auth')).auth
    const baSession = await authInstance.api.getSession({ headers: input.headers })
    if (baSession?.user) {
      return {
        status: 'authenticated',
        authMethod: 'better-auth',
        user: {
          id: baSession.user.id,
          displayName: baSession.user.name,
          isAdmin: Boolean(baSession.user.isAdmin),
        },
      }
    }
  }

  const legacyCookie =
    input.authCookie ?? readCookieFromHeaders(input.headers, LEGACY_AUTH_COOKIE_NAME)
  if (!legacyCookie) {
    return { status: 'unauthenticated' }
  }

  const authHash = await sha256Hex(legacyCookie)
  const row = await getLegacySessionUser.run(db, { auth_token_hash: authHash })
  if (!row || Boolean(row.is_claimed)) {
    return { status: 'unauthenticated' }
  }

  return {
    status: 'authenticated',
    authMethod: 'legacy',
    user: {
      id: row.id,
      displayName: row.display_name,
      isAdmin: Boolean(row.is_admin),
    },
  }
}
