import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClient, type Client } from '@libsql/client'

import { loadAdminSession } from '../src/lib/admin-picks'
import { createAuth, type AuthInstance } from '../src/lib/auth'
import { signInWithIdentifier } from '../src/lib/auth-actions'
import { AUTH_COOKIE_NAME } from '../src/lib/auth-cookie'
import { claimUserCredentials } from '../src/lib/claim-user'
import { claimInAppWithCredentials, loadInAppClaimState } from '../src/lib/in-app-claim'
import { sha256Hex } from '../src/lib/invite-token'
import { loadLeagueSession } from '../src/lib/league-session'
import { pushSchema, seedLaunchFixture } from './helpers/db-fixture'

const TEST_SECRET = 'test-better-auth-secret-minimum-32-chars-long'
const TEST_BASE_URL = 'http://localhost:3000'

let tmpDir: string
let db: Client
let auth: AuthInstance

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'nfl-vibes-in-app-claim-'))
  const url = `file:${join(tmpDir, 'in-app-claim.db')}`
  await pushSchema(url)
  db = createClient({ url })
  auth = createAuth(db, {
    baseURL: TEST_BASE_URL,
    secret: TEST_SECRET,
    includeTanStackCookies: false,
  })
}, 60_000)

afterAll(() => {
  db.close()
  rmSync(tmpDir, { recursive: true, force: true })
})

beforeEach(async () => {
  await seedLaunchFixture(db)
})

describe('loadInAppClaimState', () => {
  test('returns eligible for legacy-session unclaimed User, already_claimed for Better Auth User, and unauthenticated when unauthenticated', async () => {
    // Unauthenticated
    expect(await loadInAppClaimState(db, { authInstance: auth })).toEqual({
      status: 'unauthenticated',
    })

    // Legacy-session unclaimed User
    await db.execute(`UPDATE user SET is_admin = 1 WHERE id = 'u-vic'`)
    const legacyToken = 'vic-legacy-session-token'
    await db.execute({
      sql: `INSERT INTO user_session (id, user_id, token_hash) VALUES ('us-vic-1', 'u-vic', ?)`,
      args: [await sha256Hex(legacyToken)],
    })

    expect(
      await loadInAppClaimState(db, {
        headers: new Headers({ cookie: `${AUTH_COOKIE_NAME}=${legacyToken}` }),
        authCookie: legacyToken,
        authInstance: auth,
      }),
    ).toEqual({
      status: 'eligible',
      user: {
        id: 'u-vic',
        displayName: 'Vic',
        isAdmin: true,
      },
    })

    // Better Auth claimed User
    const claimed = await claimUserCredentials(db, auth, {
      userId: 'u-jesse',
      email: 'jesse@example.com',
      username: 'jesse_picks',
      password: 'StrongPassword123!',
    })
    if (claimed.status !== 'claimed') throw new Error('expected claimed')

    expect(
      await loadInAppClaimState(db, {
        headers: new Headers({ cookie: claimed.sessionCookieHeader }),
        authInstance: auth,
      }),
    ).toEqual({
      status: 'already_claimed',
    })
  })
})

describe('claimInAppWithCredentials', () => {
  test('attaches credentials to existing user.id, preserves Display Name/Picks/Player/League ownership/isAdmin, clears invite tokens and legacy sessions, calls clearLegacyCookie, and rejects old legacy cookie', async () => {
    await db.execute(`UPDATE user SET is_admin = 1 WHERE id = 'u-vic'`)
    const legacyToken = 'vic-in-app-legacy-token'
    await db.execute({
      sql: `INSERT INTO user_session (id, user_id, token_hash) VALUES ('us-vic-1', 'u-vic', ?)`,
      args: [await sha256Hex(legacyToken)],
    })
    await db.execute(
      `INSERT INTO ref_team (id, short_name, name) VALUES ('BUF', 'BUF', 'Buffalo Bills')`,
    )
    await db.execute(
      `INSERT INTO ref_team (id, short_name, name) VALUES ('KC', 'KC', 'Kansas City Chiefs')`,
    )
    await db.execute(
      `INSERT INTO ref_game (id, season, week, home_team_id, away_team_id) VALUES ('g-1', 2026, 1, 'BUF', 'KC')`,
    )
    await db.execute(
      `INSERT INTO pick (id, player_id, game_id, team_id) VALUES ('pk-1', 'lg-1:u-vic', 'g-1', 'BUF')`,
    )

    const legacyHeaders = new Headers({ cookie: `${AUTH_COOKIE_NAME}=${legacyToken}` })
    let clearedLegacyCookie = false

    const result = await claimInAppWithCredentials(
      db,
      { headers: legacyHeaders, authCookie: legacyToken },
      {
        email: '  Vic@Example.COM  ',
        username: '  Vic_Commish  ',
        password: 'StrongPassword123!',
        authInstance: auth,
        clearLegacyCookie: () => {
          clearedLegacyCookie = true
        },
      },
    )

    expect(result.status).toBe('claimed')
    if (result.status !== 'claimed') throw new Error('expected claimed')
    expect(result.userId).toBe('u-vic')
    expect(result.displayName).toBe('Vic')
    expect(result.email).toBe('vic@example.com')
    expect(result.username).toBe('vic_commish')
    expect(result.headers.getSetCookie().join('; ')).toContain('better-auth.session_token=')
    expect(result.sessionCookieHeader).toContain('better-auth.session_token=')
    expect(clearedLegacyCookie).toBe(true)

    // No duplicate User created; Display Name and isAdmin preserved untouched
    const users = await db.execute(
      `SELECT id, display_name, email, username, display_username, is_admin FROM user`,
    )
    expect(users.rows).toHaveLength(2)
    const vic = users.rows.find((r) => r.id === 'u-vic')!
    expect(vic.display_name).toBe('Vic')
    expect(vic.email).toBe('vic@example.com')
    expect(vic.username).toBe('vic_commish')
    expect(vic.display_username).toBe('Vic_Commish')
    expect(vic.is_admin).toBe(1)

    // Player row intact and invite_token_hash cleared
    const player = (
      await db.execute(`SELECT id, league_id, user_id, invite_token_hash FROM player WHERE user_id = 'u-vic'`)
    ).rows[0]!
    expect(player.id).toBe('lg-1:u-vic')
    expect(player.league_id).toBe('lg-1')
    expect(player.invite_token_hash).toBeNull()

    // Legacy user_session rows deleted
    const legacySessions = await db.execute(`SELECT id FROM user_session WHERE user_id = 'u-vic'`)
    expect(legacySessions.rows).toHaveLength(0)

    // Existing Picks and League ownership preserved
    const pick = (await db.execute(`SELECT id, player_id, team_id FROM pick WHERE id = 'pk-1'`)).rows[0]!
    expect(pick.player_id).toBe('lg-1:u-vic')
    expect(pick.team_id).toBe('BUF')
    const league = (await db.execute(`SELECT created_by FROM league WHERE id = 'lg-1'`)).rows[0]!
    expect(league.created_by).toBe('u-vic')

    // Issued Better Auth session works for loadLeagueSession, loadAdminSession, and loadInAppClaimState
    const baHeaders = new Headers({ cookie: result.sessionCookieHeader })
    expect(
      await loadLeagueSession(db, 'lg-1', { headers: baHeaders, authInstance: auth }),
    ).toEqual({
      status: 'player',
      authMethod: 'better-auth',
      leagueId: 'lg-1',
      leagueName: 'Manning men',
      currentUser: { id: 'u-vic', displayName: 'Vic', isOwner: true },
    })
    expect(
      await loadAdminSession(db, { headers: baHeaders, authInstance: auth }),
    ).toEqual({
      status: 'admin',
      authMethod: 'better-auth',
      currentUser: { id: 'u-vic', displayName: 'Vic' },
    })
    expect(
      await loadInAppClaimState(db, { headers: baHeaders, authInstance: auth }),
    ).toEqual({
      status: 'already_claimed',
    })

    // Old legacy cookie is rejected by loadLeagueSession and loadAdminSession
    expect(
      await loadLeagueSession(db, 'lg-1', {
        headers: legacyHeaders,
        authCookie: legacyToken,
        authInstance: auth,
      }),
    ).toEqual({ status: 'unauthorized' })
    expect(
      await loadAdminSession(db, {
        headers: legacyHeaders,
        authCookie: legacyToken,
        authInstance: auth,
      }),
    ).toEqual({ status: 'unauthorized' })

    // Subsequent sign-in works with both email and username
    expect(
      (
        await signInWithIdentifier(auth, {
          identifier: 'vic@example.com',
          password: 'StrongPassword123!',
        })
      ).status,
    ).toBe('authenticated')
    expect(
      (
        await signInWithIdentifier(auth, {
          identifier: 'vic_commish',
          password: 'StrongPassword123!',
        })
      ).status,
    ).toBe('authenticated')
  })

  test('rejects unauthenticated callers, already-claimed callers, duplicate email/username, and invalid inputs without mutating DB or invalidating legacy session', async () => {
    // Unauthenticated caller
    let clearedLegacyCookie = false
    const unauth = await claimInAppWithCredentials(
      db,
      { authInstance: auth },
      {
        email: 'anon@example.com',
        username: 'anon_user',
        password: 'StrongPassword123!',
        clearLegacyCookie: () => {
          clearedLegacyCookie = true
        },
      },
    )
    expect(unauth.status).toBe('unauthenticated')
    expect(clearedLegacyCookie).toBe(false)

    // Claim Vic first via Better Auth
    const vicClaimed = await claimUserCredentials(db, auth, {
      userId: 'u-vic',
      email: 'vic@example.com',
      username: 'vic_handle',
      password: 'StrongPassword123!',
    })
    if (vicClaimed.status !== 'claimed') throw new Error('expected claimed')

    // Already-claimed Better Auth caller
    const alreadyClaimed = await claimInAppWithCredentials(
      db,
      {
        headers: new Headers({ cookie: vicClaimed.sessionCookieHeader }),
        authInstance: auth,
      },
      {
        email: 'vic2@example.com',
        username: 'vic_handle_2',
        password: 'StrongPassword123!',
        clearLegacyCookie: () => {
          clearedLegacyCookie = true
        },
      },
    )
    expect(alreadyClaimed.status).toBe('already_claimed')
    expect(clearedLegacyCookie).toBe(false)

    // Give Jesse a legacy session
    const jesseLegacyToken = 'jesse-legacy-token'
    await db.execute({
      sql: `INSERT INTO user_session (id, user_id, token_hash) VALUES ('us-jesse-1', 'u-jesse', ?)`,
      args: [await sha256Hex(jesseLegacyToken)],
    })
    const jesseAuth = {
      headers: new Headers({ cookie: `${AUTH_COOKIE_NAME}=${jesseLegacyToken}` }),
      authCookie: jesseLegacyToken,
      authInstance: auth,
    }

    // Duplicate email (case-insensitive)
    expect(
      await claimInAppWithCredentials(db, jesseAuth, {
        email: 'VIC@EXAMPLE.COM',
        username: 'jesse_handle',
        password: 'StrongPassword123!',
        clearLegacyCookie: () => {
          clearedLegacyCookie = true
        },
      }),
    ).toMatchObject({ status: 'email_taken' })

    // Duplicate username (case-insensitive)
    expect(
      await claimInAppWithCredentials(db, jesseAuth, {
        email: 'jesse@example.com',
        username: 'VIC_HANDLE',
        password: 'StrongPassword123!',
        clearLegacyCookie: () => {
          clearedLegacyCookie = true
        },
      }),
    ).toMatchObject({ status: 'username_taken' })

    // Invalid email
    expect(
      await claimInAppWithCredentials(db, jesseAuth, {
        email: 'not-an-email',
        username: 'jesse_handle',
        password: 'StrongPassword123!',
        clearLegacyCookie: () => {
          clearedLegacyCookie = true
        },
      }),
    ).toMatchObject({ status: 'invalid_email' })

    // Invalid username
    expect(
      await claimInAppWithCredentials(db, jesseAuth, {
        email: 'jesse@example.com',
        username: 'bad handle!',
        password: 'StrongPassword123!',
        clearLegacyCookie: () => {
          clearedLegacyCookie = true
        },
      }),
    ).toMatchObject({ status: 'invalid_username' })

    // Invalid password
    expect(
      await claimInAppWithCredentials(db, jesseAuth, {
        email: 'jesse@example.com',
        username: 'jesse_handle',
        password: 'short',
        clearLegacyCookie: () => {
          clearedLegacyCookie = true
        },
      }),
    ).toMatchObject({ status: 'invalid_password' })

    expect(clearedLegacyCookie).toBe(false)

    // Jesse's DB state, invite token, and legacy session remain untouched and valid
    const jesseAccounts = await db.execute(`SELECT id FROM account WHERE user_id = 'u-jesse'`)
    expect(jesseAccounts.rows).toHaveLength(0)
    const jessePlayer = (
      await db.execute(`SELECT invite_token_hash FROM player WHERE id = 'lg-1:u-jesse'`)
    ).rows[0]!
    expect(jessePlayer.invite_token_hash).not.toBeNull()
    const jesseSessions = await db.execute(`SELECT id FROM user_session WHERE user_id = 'u-jesse'`)
    expect(jesseSessions.rows).toHaveLength(1)
    expect(await loadInAppClaimState(db, jesseAuth)).toEqual({
      status: 'eligible',
      user: { id: 'u-jesse', displayName: 'Jesse', isAdmin: false },
    })
    expect(await loadLeagueSession(db, 'lg-1', jesseAuth)).toEqual({
      status: 'player',
      authMethod: 'legacy',
      leagueId: 'lg-1',
      leagueName: 'Manning men',
      currentUser: { id: 'u-jesse', displayName: 'Jesse', isOwner: false },
    })
  })
})
