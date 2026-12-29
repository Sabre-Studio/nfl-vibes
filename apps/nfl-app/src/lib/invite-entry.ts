import type { Client } from '@libsql/client'

import type { AuthInstance } from './auth'
import {
  normalizeSessionAuthInput,
  resolveAuthSession,
  type SessionAuthArg,
} from './auth-session'
import { claimUserCredentials, validateClaimInput, type ClaimField } from './claim-user'
import { constantTimeEqualHex, parseInviteToken, sha256Hex } from './invite-token'
import getLeaguePlayerByUser from './queries/get-league-player-by-user.sql'
import getPlayerInvite from './queries/get-player-invite.sql'

export type ResolveInviteResult =
  | {
      status: 'fresh'
      leagueId: string
      leagueName: string
      ownerName: string
      playerId: string
      displayName: string
    }
  | {
      status: 'already_entered_same_browser'
      leagueId: string
      leagueName: string
    }
  | {
      status: 'used'
      leagueName: string
      ownerName: string
    }
  | {
      status: 'not_found'
    }

export type ClaimViaInviteInput = {
  rawToken: string
  displayName: string
  email: string
  username: string
  password: string
  authInput?: SessionAuthArg
  headers?: Headers
  clearLegacyCookie?: () => void
}

export type ClaimViaInviteResult =
  | {
      status: 'entered'
      leagueId: string
      userId: string
      sessionCookieHeader: string
      setCookieHeaders: string[]
    }
  | {
      status: 'already_entered_same_browser'
      leagueId: string
    }
  | {
      status: 'used'
      leagueName: string
      ownerName: string
    }
  | {
      status: 'not_found'
    }
  | {
      status: 'already_player'
      leagueId: string
      leagueName: string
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

type InviteTxFailure =
  | { status: 'not_found' }
  | { status: 'used'; leagueName: string; ownerName: string }

export async function resolveInvite(
  db: Client,
  rawToken: string,
  authInput: SessionAuthArg,
): Promise<ResolveInviteResult> {
  const parsed = parseInviteToken(rawToken)
  if (!parsed) return { status: 'not_found' }

  const player = await getPlayerInvite.run(db, { player_id: parsed.playerId })
  if (!player) return { status: 'not_found' }

  const resolvedAuth = await resolveAuthSession(db, authInput)
  if (
    resolvedAuth.status === 'authenticated' &&
    resolvedAuth.authMethod === 'better-auth' &&
    resolvedAuth.user.id === player.user_id
  ) {
    return {
      status: 'already_entered_same_browser',
      leagueId: player.league_id,
      leagueName: player.league_name,
    }
  }

  const secretHash = await sha256Hex(parsed.secret)
  if (
    !player.is_claimed &&
    player.invite_token_hash !== null &&
    constantTimeEqualHex(player.invite_token_hash, secretHash)
  ) {
    return {
      status: 'fresh',
      leagueId: player.league_id,
      leagueName: player.league_name,
      ownerName: player.owner_name,
      playerId: player.player_id,
      displayName: player.display_name,
    }
  }

  return {
    status: 'used',
    leagueName: player.league_name,
    ownerName: player.owner_name,
  }
}

export async function claimViaInvite(
  db: Client,
  authInstance: AuthInstance,
  input: ClaimViaInviteInput,
): Promise<ClaimViaInviteResult> {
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

  const parsed = parseInviteToken(input.rawToken)
  if (!parsed) return { status: 'not_found' }

  const player = await getPlayerInvite.run(db, { player_id: parsed.playerId })
  if (!player) return { status: 'not_found' }

  const normalizedAuth = normalizeSessionAuthInput(input.authInput)
  const effectiveAuthInput = {
    ...normalizedAuth,
    headers: normalizedAuth.headers ?? input.headers,
    authInstance: normalizedAuth.authInstance ?? authInstance,
  }

  const resolvedAuth = await resolveAuthSession(db, effectiveAuthInput)
  if (resolvedAuth.status === 'authenticated') {
    if (resolvedAuth.authMethod === 'better-auth' && resolvedAuth.user.id === player.user_id) {
      return { status: 'already_entered_same_browser', leagueId: player.league_id }
    }
    if (resolvedAuth.user.id !== player.user_id) {
      const existingPlayer = await getLeaguePlayerByUser.run(db, {
        league_id: player.league_id,
        user_id: resolvedAuth.user.id,
      })
      if (existingPlayer) {
        return {
          status: 'already_player',
          leagueId: player.league_id,
          leagueName: player.league_name,
        }
      }
    }
  }

  const expectedInviteHash = await sha256Hex(parsed.secret)
  if (
    player.is_claimed ||
    player.invite_token_hash === null ||
    !constantTimeEqualHex(player.invite_token_hash, expectedInviteHash)
  ) {
    return {
      status: 'used',
      leagueName: player.league_name,
      ownerName: player.owner_name,
    }
  }

  const claimResult = await claimUserCredentials<InviteTxFailure>(db, authInstance, {
    userId: player.user_id,
    email: input.email,
    username: input.username,
    password: input.password,
    displayName: input.displayName,
    headers: input.headers ?? normalizedAuth.headers,
    clearLegacyCookie: input.clearLegacyCookie,
    verifyInTransaction: async (tx) => {
      const freshPlayer = await getPlayerInvite.run(tx, { player_id: parsed.playerId })
      if (!freshPlayer) {
        return { ok: false, failure: { status: 'not_found' } }
      }
      if (
        freshPlayer.is_claimed ||
        freshPlayer.invite_token_hash === null ||
        !constantTimeEqualHex(freshPlayer.invite_token_hash, expectedInviteHash)
      ) {
        return {
          ok: false,
          failure: {
            status: 'used',
            leagueName: freshPlayer.league_name,
            ownerName: freshPlayer.owner_name,
          },
        }
      }
      return { ok: true }
    },
  })

  switch (claimResult.status) {
    case 'claimed':
      return {
        status: 'entered',
        leagueId: player.league_id,
        userId: claimResult.userId,
        sessionCookieHeader: claimResult.sessionCookieHeader,
        setCookieHeaders: claimResult.setCookieHeaders,
      }
    case 'guard_failed':
      return claimResult.failure
    case 'already_claimed':
      return {
        status: 'used',
        leagueName: player.league_name,
        ownerName: player.owner_name,
      }
    case 'user_not_found':
      return { status: 'not_found' }
    case 'invalid_input':
    case 'duplicate_email':
    case 'duplicate_username':
      return claimResult
  }
}
