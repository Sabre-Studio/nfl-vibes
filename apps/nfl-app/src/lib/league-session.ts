import type { Client } from '@libsql/client'

import { resolveAuthSession, type AuthMethod, type SessionAuthArg } from './auth-session'
import getDefaultLeagueSessionByUser from './queries/get-default-league-session-by-user.sql'
import getLeagueSessionByUser from './queries/get-league-session-by-user.sql'

export type LeagueSessionResult =
  | {
      status: 'player'
      authMethod: AuthMethod
      leagueId: string
      leagueName: string
      currentUser: {
        id: string
        displayName: string
        isOwner: boolean
      }
    }
  | {
      status: 'unauthorized'
    }

export async function loadLeagueSession(
  db: Client,
  leagueId: string | undefined,
  authInput: SessionAuthArg,
): Promise<LeagueSessionResult> {
  const resolved = await resolveAuthSession(db, authInput)
  if (resolved.status === 'unauthenticated') {
    return { status: 'unauthorized' }
  }

  const playerRow = leagueId
    ? await getLeagueSessionByUser.run(db, {
        user_id: resolved.user.id,
        league_id: leagueId,
      })
    : await getDefaultLeagueSessionByUser.run(db, {
        user_id: resolved.user.id,
      })

  if (!playerRow) return { status: 'unauthorized' }

  return {
    status: 'player',
    authMethod: resolved.authMethod,
    leagueId: playerRow.league_id,
    leagueName: playerRow.league_name,
    currentUser: {
      id: playerRow.user_id,
      displayName: playerRow.display_name,
      isOwner: playerRow.user_id === playerRow.owner_id,
    },
  }
}
