import type { Client } from '@libsql/client'

import type { AuthInstance } from './auth'
import type { SessionAuthArg } from './auth-session'
import type { ClaimField } from './claim-user'
import { claimViaInvite, resolveInvite, type ResolveInviteResult } from './invite-entry'

export type JoinRenderState = Exclude<
  ResolveInviteResult,
  { status: 'already_entered_same_browser' }
>

export type JoinLoadResult =
  | { kind: 'redirect'; leagueId: string }
  | { kind: 'render'; state: JoinRenderState }

export type JoinSubmitInput = {
  token: string
  displayName: string
  email: string
  username: string
  password: string
}

export type JoinSubmitResponse =
  | { status: 'entered'; leagueId: string }
  | { status: 'used'; leagueName: string; ownerName: string }
  | { status: 'not_found' }
  | { status: 'already_player'; leagueId: string; leagueName: string }
  | { status: 'invalid_input'; field: ClaimField; message: string }
  | { status: 'duplicate_email'; message: string }
  | { status: 'duplicate_username'; message: string }

export type JoinSubmitOptions = {
  authInput?: SessionAuthArg
  headers?: Headers
  authInstance?: AuthInstance
  clearLegacyCookie?: () => void
  onSessionIssued?: (session: {
    sessionCookieHeader: string
    setCookieHeaders: string[]
  }) => void
}

export async function handleJoinLoad(
  db: Client,
  rawToken: string,
  authInput: SessionAuthArg,
): Promise<JoinLoadResult> {
  const resolved = await resolveInvite(db, rawToken, authInput)
  if (resolved.status === 'already_entered_same_browser') {
    return { kind: 'redirect', leagueId: resolved.leagueId }
  }
  return { kind: 'render', state: resolved }
}

export async function handleJoinSubmit(
  db: Client,
  input: JoinSubmitInput,
  options: JoinSubmitOptions = {},
): Promise<JoinSubmitResponse> {
  const authInstance = options.authInstance ?? (await import('./auth')).auth

  const result = await claimViaInvite(db, authInstance, {
    rawToken: input.token,
    displayName: input.displayName,
    email: input.email,
    username: input.username,
    password: input.password,
    authInput: options.authInput,
    headers: options.headers,
    clearLegacyCookie: options.clearLegacyCookie,
  })

  if (result.status === 'entered') {
    options.onSessionIssued?.({
      sessionCookieHeader: result.sessionCookieHeader,
      setCookieHeaders: result.setCookieHeaders,
    })
    return { status: 'entered', leagueId: result.leagueId }
  }

  if (result.status === 'already_entered_same_browser') {
    return { status: 'entered', leagueId: result.leagueId }
  }

  return result
}
