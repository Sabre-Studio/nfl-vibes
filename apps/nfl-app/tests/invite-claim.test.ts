import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClient, type Client } from '@libsql/client'

import { loadAdminSession } from '../src/lib/admin-picks'
import { createAuth, type AuthInstance } from '../src/lib/auth'
import { signInWithIdentifier } from '../src/lib/auth-actions'
import { AUTH_COOKIE_NAME } from '../src/lib/auth-cookie'
import { claimUserCredentials, validateClaimInput } from '../src/lib/claim-user'
import { sha256Hex } from '../src/lib/invite-token'
import { loadLeagueSession } from '../src/lib/league-session'
import { pushSchema, seedLaunchFixture } from './helpers/db-fixture'

const TEST_SECRET = 'test-better-auth-secret-minimum-32-chars-long'
const TEST_BASE_URL = 'http://localhost:3000'

let tmpDir: string
let db: Client
let auth: AuthInstance

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'nfl-vibes-claim-user-'))
  const url = `file:${join(tmpDir, 'claim-user.db')}`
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

describe('validateClaimInput', () => {
  test('normalizes valid email, username, displayUsername, and optional displayName', () => {
    const result = validateClaimInput({
      email: '  Jesse.Picks@Example.COM  ',
      username: '  Jesse_Picks.1  ',
      password: 'CorrectHorseBattery1!',
      displayName: '  Jesse M.  ',
    })
    expect(result).toEqual({
      ok: true,
      email: 'jesse.picks@example.com',
      username: 'jesse_picks.1',
      displayUsername: 'Jesse_Picks.1',
      password: 'CorrectHorseBattery1!',
      displayName: 'Jesse M.',
    })
  })

  test('rejects invalid email, username, password, and displayName', () => {
    expect(
      validateClaimInput({
        email: 'not-an-email',
        username: 'jesse_picks',
        password: 'ValidPassword1!',
      }),
    ).toMatchObject({ ok: false, field: 'email' })

    expect(
      validateClaimInput({
        email: 'jesse@example.com',
        username: 'ab',
        password: 'ValidPassword1!',
      }),
    ).toMatchObject({ ok: false, field: 'username' })

    expect(
      validateClaimInput({
        email: 'jesse@example.com',
        username: 'bad-char!',
        password: 'ValidPassword1!',
      }),
    ).toMatchObject({ ok: false, field: 'username' })

    expect(
      validateClaimInput({
        email: 'jesse@example.com',
        username: 'jesse_picks',
        password: 'short7!',
      }),
    ).toMatchObject({ ok: false, field: 'password' })

    expect(
      validateClaimInput({
        email: 'jesse@example.com',
        username: 'jesse_picks',
        password: 'a'.repeat(129),
      }),
    ).toMatchObject({ ok: false, field: 'password' })

    expect(
      validateClaimInput({
        email: 'jesse@example.com',
        username: 'jesse_picks',
        password: 'ValidPassword1!',
        displayName: '   ',
      }),
    ).toMatchObject({ ok: false, field: 'displayName' })

    expect(
      validateClaimInput({
        email: 'jesse@example.com',
        username: 'jesse_picks',
        password: 'ValidPassword1!',
        displayName: 'x'.repeat(61),
      }),
    ).toMatchObject({ ok: false, field: 'displayName' })
  })
})

describe('claimUserCredentials', () => {
  test('claims an unclaimed User in-place, preserves id/isAdmin/ownership/picks, clears invite tokens and legacy sessions, and issues a Better Auth session', async () => {
    // Give Vic admin flag, a legacy session, and an existing pick
    await db.execute(`UPDATE user SET is_admin = 1 WHERE id = 'u-vic'`)
    const legacyToken = 'vic-old-legacy-token'
    await db.execute({
      sql: `INSERT INTO user_session (id, user_id, token_hash) VALUES ('us-vic-1', 'u-vic', ?)`,
      args: [await sha256Hex(legacyToken)],
    })
    await db.execute(`INSERT INTO ref_team (id, short_name, name) VALUES ('BUF', 'BUF', 'Buffalo Bills')`)
    await db.execute(`INSERT INTO ref_team (id, short_name, name) VALUES ('KC', 'KC', 'Kansas City Chiefs')`)
    await db.execute(
      `INSERT INTO ref_game (id, season, week, home_team_id, away_team_id) VALUES ('g-1', 2026, 1, 'BUF', 'KC')`,
    )
    await db.execute(
      `INSERT INTO pick (id, player_id, game_id, team_id) VALUES ('pk-1', 'lg-1:u-vic', 'g-1', 'BUF')`,
    )

    let clearedLegacyCookie = false
    const result = await claimUserCredentials(db, auth, {
      userId: 'u-vic',
      email: 'Vic@Example.com',
      username: 'Vic_Commish',
      password: 'StrongPassword123!',
      displayName: 'Vic T.',
      clearLegacyCookie: () => {
        clearedLegacyCookie = true
      },
    })

    expect(result.status).toBe('claimed')
    if (result.status !== 'claimed') throw new Error('expected claimed')
    expect(result.userId).toBe('u-vic')
    expect(result.email).toBe('vic@example.com')
    expect(result.username).toBe('vic_commish')
    expect(result.displayName).toBe('Vic T.')
    expect(result.sessionCookieHeader).toContain('better-auth.session_token=')
    expect(clearedLegacyCookie).toBe(true)

    // Same user row updated in-place; no duplicate user created
    const users = await db.execute(`SELECT id, display_name, email, email_verified, username, display_username, is_admin FROM user`)
    expect(users.rows).toHaveLength(2)
    const vic = users.rows.find((r) => r.id === 'u-vic')!
    expect(vic.display_name).toBe('Vic T.')
    expect(vic.email).toBe('vic@example.com')
    expect(vic.email_verified).toBe(0)
    expect(vic.username).toBe('vic_commish')
    expect(vic.display_username).toBe('Vic_Commish')
    expect(vic.is_admin).toBe(1)

    // Credential account attached to the same user
    const accounts = await db.execute(`SELECT account_id, provider_id, user_id, password FROM account WHERE user_id = 'u-vic'`)
    expect(accounts.rows).toHaveLength(1)
    expect(accounts.rows[0]?.account_id).toBe('u-vic')
    expect(accounts.rows[0]?.provider_id).toBe('credential')
    expect(accounts.rows[0]?.password).toBeTruthy()
    expect(accounts.rows[0]?.password).not.toBe('StrongPassword123!')

    // Invite token cleared on player rows
    const player = (await db.execute(`SELECT invite_token_hash FROM player WHERE user_id = 'u-vic'`)).rows[0]!
    expect(player.invite_token_hash).toBeNull()

    // Legacy user_session rows deleted
    const legacySessions = await db.execute(`SELECT id FROM user_session WHERE user_id = 'u-vic'`)
    expect(legacySessions.rows).toHaveLength(0)

    // Existing pick and league ownership preserved
    const pick = (await db.execute(`SELECT id, player_id, team_id FROM pick WHERE id = 'pk-1'`)).rows[0]!
    expect(pick.player_id).toBe('lg-1:u-vic')
    expect(pick.team_id).toBe('BUF')
    const league = (await db.execute(`SELECT created_by FROM league WHERE id = 'lg-1'`)).rows[0]!
    expect(league.created_by).toBe('u-vic')

    // Issued Better Auth session works for loadLeagueSession and loadAdminSession
    const baHeaders = new Headers({ cookie: result.sessionCookieHeader })
    expect(
      await loadLeagueSession(db, 'lg-1', { headers: baHeaders, authInstance: auth }),
    ).toEqual({
      status: 'player',
      authMethod: 'better-auth',
      leagueId: 'lg-1',
      leagueName: 'Manning men',
      currentUser: { id: 'u-vic', displayName: 'Vic T.', isOwner: true },
    })
    expect(
      await loadAdminSession(db, { headers: baHeaders, authInstance: auth }),
    ).toEqual({
      status: 'admin',
      authMethod: 'better-auth',
      currentUser: { id: 'u-vic', displayName: 'Vic T.' },
    })

    // Old legacy cookie is rejected by both loadLeagueSession and loadAdminSession
    const legacyHeaders = new Headers({ cookie: `${AUTH_COOKIE_NAME}=${legacyToken}` })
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
    const emailSignIn = await signInWithIdentifier(auth, {
      identifier: 'vic@example.com',
      password: 'StrongPassword123!',
    })
    expect(emailSignIn.status).toBe('authenticated')

    const usernameSignIn = await signInWithIdentifier(auth, {
      identifier: 'vic_commish',
      password: 'StrongPassword123!',
    })
    expect(usernameSignIn.status).toBe('authenticated')
  })

  test('rejects duplicate email, duplicate username, and already-claimed user without mutating DB', async () => {
    const first = await claimUserCredentials(db, auth, {
      userId: 'u-vic',
      email: 'vic@example.com',
      username: 'vic_handle',
      password: 'StrongPassword123!',
    })
    expect(first.status).toBe('claimed')

    // Already claimed
    const secondVic = await claimUserCredentials(db, auth, {
      userId: 'u-vic',
      email: 'vic2@example.com',
      username: 'vic_handle_2',
      password: 'StrongPassword123!',
    })
    expect(secondVic.status).toBe('already_claimed')

    // Duplicate email (case-insensitive)
    const dupEmail = await claimUserCredentials(db, auth, {
      userId: 'u-jesse',
      email: 'VIC@EXAMPLE.COM',
      username: 'jesse_handle',
      password: 'StrongPassword123!',
    })
    expect(dupEmail.status).toBe('duplicate_email')

    // Duplicate username (case-insensitive)
    const dupUsername = await claimUserCredentials(db, auth, {
      userId: 'u-jesse',
      email: 'jesse@example.com',
      username: 'VIC_HANDLE',
      password: 'StrongPassword123!',
    })
    expect(dupUsername.status).toBe('duplicate_username')

    // Jesse remains unclaimed with invite_token_hash intact
    const jesseAccounts = await db.execute(`SELECT id FROM account WHERE user_id = 'u-jesse'`)
    expect(jesseAccounts.rows).toHaveLength(0)
    const jessePlayer = (
      await db.execute(`SELECT invite_token_hash FROM player WHERE id = 'lg-1:u-jesse'`)
    ).rows[0]!
    expect(jessePlayer.invite_token_hash).not.toBeNull()
  })
})
