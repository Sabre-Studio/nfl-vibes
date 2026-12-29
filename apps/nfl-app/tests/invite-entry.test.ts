import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClient, type Client } from '@libsql/client'

import { loadAdminSession } from '../src/lib/admin-picks'
import { createAuth, type AuthInstance } from '../src/lib/auth'
import { signInWithIdentifier } from '../src/lib/auth-actions'
import { AUTH_COOKIE_NAME } from '../src/lib/auth-cookie'
import { claimViaInvite, resolveInvite } from '../src/lib/invite-entry'
import { createInviteToken, sha256Hex } from '../src/lib/invite-token'
import { loadLeagueSession } from '../src/lib/league-session'
import { pushSchema, seedLaunchFixture } from './helpers/db-fixture'

const TEST_SECRET = 'test-better-auth-secret-minimum-32-chars-long'
const TEST_BASE_URL = 'http://localhost:3000'

let tmpDir: string
let client: Client
let auth: AuthInstance

describe('invite entry resolution and credential claiming', () => {
  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nfl-vibes-invite-entry-'))
    const url = `file:${join(tmpDir, 'invite-entry.db')}`
    await pushSchema(url)
    client = createClient({ url })
    auth = createAuth(client, {
      baseURL: TEST_BASE_URL,
      secret: TEST_SECRET,
      includeTanStackCookies: false,
    })
  }, 120_000)

  afterAll(() => {
    client.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  beforeEach(async () => {
    await seedLaunchFixture(client)
  })

  test('resolves a fresh locator-plus-secret Invite Link with League, Owner, and editable Player name', async () => {
    const { jesseInvite } = await seedLaunchFixture(client)

    const result = await resolveInvite(client, jesseInvite.token, { authInstance: auth })

    expect(result).toEqual({
      status: 'fresh',
      leagueId: 'lg-1',
      leagueName: 'Manning men',
      ownerName: 'Vic',
      playerId: 'lg-1:u-jesse',
      displayName: 'Jesse',
    })
  })

  test('returns fresh (not redirect) when visitor has a legacy cookie for the unclaimed Player', async () => {
    const { jesseInvite } = await seedLaunchFixture(client)
    const legacyToken = 'jesse-legacy-cookie-token'
    await client.execute({
      sql: `INSERT INTO user_session (id, user_id, token_hash) VALUES ('us-jesse-1', 'u-jesse', ?)`,
      args: [await sha256Hex(legacyToken)],
    })

    const result = await resolveInvite(client, jesseInvite.token, {
      headers: new Headers({ cookie: `${AUTH_COOKIE_NAME}=${legacyToken}` }),
      authCookie: legacyToken,
      authInstance: auth,
    })

    expect(result).toEqual({
      status: 'fresh',
      leagueId: 'lg-1',
      leagueName: 'Manning men',
      ownerName: 'Vic',
      playerId: 'lg-1:u-jesse',
      displayName: 'Jesse',
    })
  })

  test('returns not_found for malformed or unknown locators without revealing credential details', async () => {
    const unknownInvite = await createInviteToken('lg-1:u-missing')

    for (const badToken of [
      '',
      'not-a-token',
      'a.b.c',
      '.secret',
      'locator.',
      '!!!.secret',
      unknownInvite.token,
    ]) {
      const result = await resolveInvite(client, badToken, { authInstance: auth })
      expect(result).toEqual({ status: 'not_found' })
    }
  })

  test('claiming via valid Invite Link updates Display Name, attaches credentials in-place, clears invite & legacy sessions, issues Better Auth session, and never creates user_session', async () => {
    const { jesseInvite } = await seedLaunchFixture(client)
    await client.execute(`UPDATE user SET is_admin = 1 WHERE id = 'u-jesse'`)
    const oldLegacyToken = 'jesse-pre-claim-legacy'
    await client.execute({
      sql: `INSERT INTO user_session (id, user_id, token_hash) VALUES ('us-jesse-old', 'u-jesse', ?)`,
      args: [await sha256Hex(oldLegacyToken)],
    })

    let clearedLegacy = false
    const claimed = await claimViaInvite(client, auth, {
      rawToken: jesseInvite.token,
      displayName: '  Jesse M.  ',
      email: 'Jesse@Example.com',
      username: 'Jesse_M',
      password: 'CorrectHorseBattery1!',
      authInput: {
        headers: new Headers({ cookie: `${AUTH_COOKIE_NAME}=${oldLegacyToken}` }),
        authCookie: oldLegacyToken,
        authInstance: auth,
      },
      clearLegacyCookie: () => {
        clearedLegacy = true
      },
    })

    expect(claimed.status).toBe('entered')
    if (claimed.status !== 'entered') throw new Error('expected entered')
    expect(claimed.leagueId).toBe('lg-1')
    expect(claimed.userId).toBe('u-jesse')
    expect(claimed.sessionCookieHeader).toContain('better-auth.session_token=')
    expect(clearedLegacy).toBe(true)

    // No duplicate user; same user updated in-place with is_admin preserved
    const users = await client.execute(
      `SELECT id, display_name, email, username, display_username, is_admin FROM user`,
    )
    expect(users.rows).toHaveLength(2)
    const jesse = users.rows.find((r) => r.id === 'u-jesse')!
    expect(jesse.display_name).toBe('Jesse M.')
    expect(jesse.email).toBe('jesse@example.com')
    expect(jesse.username).toBe('jesse_m')
    expect(jesse.display_username).toBe('Jesse_M')
    expect(jesse.is_admin).toBe(1)

    // invite_token_hash cleared and no user_session rows exist
    const playerRow = (
      await client.execute(`SELECT invite_token_hash FROM player WHERE id = 'lg-1:u-jesse'`)
    ).rows[0]!
    expect(playerRow.invite_token_hash).toBeNull()

    const legacySessions = await client.execute(
      `SELECT id FROM user_session WHERE user_id = 'u-jesse'`,
    )
    expect(legacySessions.rows).toHaveLength(0)

    // Better Auth session works for loadLeagueSession and loadAdminSession
    const baHeaders = new Headers({ cookie: claimed.sessionCookieHeader })
    expect(
      await loadLeagueSession(client, 'lg-1', { headers: baHeaders, authInstance: auth }),
    ).toEqual({
      status: 'player',
      authMethod: 'better-auth',
      leagueId: 'lg-1',
      leagueName: 'Manning men',
      currentUser: { id: 'u-jesse', displayName: 'Jesse M.', isOwner: false },
    })
    expect(await loadAdminSession(client, { headers: baHeaders, authInstance: auth })).toEqual({
      status: 'admin',
      authMethod: 'better-auth',
      currentUser: { id: 'u-jesse', displayName: 'Jesse M.' },
    })

    // Old legacy cookie is rejected by loadLeagueSession and loadAdminSession
    const legacyHeaders = new Headers({ cookie: `${AUTH_COOKIE_NAME}=${oldLegacyToken}` })
    expect(
      await loadLeagueSession(client, 'lg-1', {
        headers: legacyHeaders,
        authCookie: oldLegacyToken,
        authInstance: auth,
      }),
    ).toEqual({ status: 'unauthorized' })
    expect(
      await loadAdminSession(client, {
        headers: legacyHeaders,
        authCookie: oldLegacyToken,
        authInstance: auth,
      }),
    ).toEqual({ status: 'unauthorized' })

    // Reopening the Invite Link in the same Better Auth browser redirects straight in
    const sameBrowserReopen = await resolveInvite(client, jesseInvite.token, {
      headers: baHeaders,
      authInstance: auth,
    })
    expect(sameBrowserReopen).toEqual({
      status: 'already_entered_same_browser',
      leagueId: 'lg-1',
      leagueName: 'Manning men',
    })

    // Reusing the old Invite Link in another browser returns used and is rejected
    const otherBrowserOpen = await resolveInvite(client, jesseInvite.token, { authInstance: auth })
    expect(otherBrowserOpen).toEqual({
      status: 'used',
      leagueName: 'Manning men',
      ownerName: 'Vic',
    })

    const reuseAttempt = await claimViaInvite(client, auth, {
      rawToken: jesseInvite.token,
      displayName: 'Impostor',
      email: 'impostor@example.com',
      username: 'impostor_user',
      password: 'CorrectHorseBattery1!',
    })
    expect(reuseAttempt).toEqual({
      status: 'used',
      leagueName: 'Manning men',
      ownerName: 'Vic',
    })

    // Subsequent sign-in works with both email and username
    expect(
      (
        await signInWithIdentifier(auth, {
          identifier: 'jesse@example.com',
          password: 'CorrectHorseBattery1!',
        })
      ).status,
    ).toBe('authenticated')
    expect(
      (
        await signInWithIdentifier(auth, {
          identifier: 'jesse_m',
          password: 'CorrectHorseBattery1!',
        })
      ).status,
    ).toBe('authenticated')
  })

  test('concurrent claim submissions for the same Invite Link allow only one to succeed', async () => {
    const { jesseInvite } = await seedLaunchFixture(client)

    const [first, second] = await Promise.all([
      claimViaInvite(client, auth, {
        rawToken: jesseInvite.token,
        displayName: 'Jesse One',
        email: 'jesse1@example.com',
        username: 'jesse_one',
        password: 'CorrectHorseBattery1!',
      }),
      claimViaInvite(client, auth, {
        rawToken: jesseInvite.token,
        displayName: 'Jesse Two',
        email: 'jesse2@example.com',
        username: 'jesse_two',
        password: 'CorrectHorseBattery1!',
      }),
    ])

    const statuses = [first.status, second.status].sort()
    expect(statuses).toEqual(['entered', 'used'])

    const accounts = await client.execute(`SELECT id FROM account WHERE user_id = 'u-jesse'`)
    expect(accounts.rows).toHaveLength(1)

    const legacySessions = await client.execute(`SELECT id FROM user_session`)
    expect(legacySessions.rows).toHaveLength(0)
  })

  test('rejects stale secret, existing League Player, duplicate email/username, short password, and blank display name without modifying DB or invalidating invite', async () => {
    const { vicInvite, jesseInvite } = await seedLaunchFixture(client)

    // Stale secret
    const staleSecretToken = `${jesseInvite.token.split('.')[0]}.wrong-secret-value`
    const staleResult = await claimViaInvite(client, auth, {
      rawToken: staleSecretToken,
      displayName: 'Stale Attempt',
      email: 'stale@example.com',
      username: 'stale_user',
      password: 'CorrectHorseBattery1!',
    })
    expect(staleResult).toEqual({
      status: 'used',
      leagueName: 'Manning men',
      ownerName: 'Vic',
    })

    // Blank display name
    const blankName = await claimViaInvite(client, auth, {
      rawToken: jesseInvite.token,
      displayName: '   ',
      email: 'jesse@example.com',
      username: 'jesse_user',
      password: 'CorrectHorseBattery1!',
    })
    expect(blankName).toEqual({
      status: 'invalid_input',
      field: 'displayName',
      message: 'Enter a display name.',
    })

    // Short password
    const shortPass = await claimViaInvite(client, auth, {
      rawToken: jesseInvite.token,
      displayName: 'Jesse',
      email: 'jesse@example.com',
      username: 'jesse_user',
      password: 'short',
    })
    expect(shortPass.status).toBe('invalid_input')
    if (shortPass.status === 'invalid_input') {
      expect(shortPass.field).toBe('password')
    }

    // Claim Vic first
    const vicClaimed = await claimViaInvite(client, auth, {
      rawToken: vicInvite.token,
      displayName: 'Vic',
      email: 'vic@example.com',
      username: 'vic_owner',
      password: 'CorrectHorseBattery1!',
    })
    expect(vicClaimed.status).toBe('entered')
    if (vicClaimed.status !== 'entered') throw new Error('expected Vic to claim')

    // Vic already a Player in this League trying to claim Jesse's link
    const dupPlayer = await claimViaInvite(client, auth, {
      rawToken: jesseInvite.token,
      displayName: 'Vic Trying Jesse Link',
      email: 'other@example.com',
      username: 'other_user',
      password: 'CorrectHorseBattery1!',
      authInput: {
        headers: new Headers({ cookie: vicClaimed.sessionCookieHeader }),
        authInstance: auth,
      },
    })
    expect(dupPlayer).toEqual({
      status: 'already_player',
      leagueId: 'lg-1',
      leagueName: 'Manning men',
    })

    // Duplicate email
    const dupEmail = await claimViaInvite(client, auth, {
      rawToken: jesseInvite.token,
      displayName: 'Jesse',
      email: 'VIC@example.com',
      username: 'jesse_unique',
      password: 'CorrectHorseBattery1!',
    })
    expect(dupEmail.status).toBe('duplicate_email')

    // Duplicate username
    const dupUsername = await claimViaInvite(client, auth, {
      rawToken: jesseInvite.token,
      displayName: 'Jesse',
      email: 'jesse@example.com',
      username: 'VIC_OWNER',
      password: 'CorrectHorseBattery1!',
    })
    expect(dupUsername.status).toBe('duplicate_username')

    // Jesse's invite token and unclaimed state remain completely intact
    const jessePlayer = (
      await client.execute(`SELECT user_id, invite_token_hash FROM player WHERE id = 'lg-1:u-jesse'`)
    ).rows[0]!
    expect(jessePlayer.user_id).toBe('u-jesse')
    expect(jessePlayer.invite_token_hash).toBe(jesseInvite.secretHash)

    const jesseAccounts = await client.execute(`SELECT id FROM account WHERE user_id = 'u-jesse'`)
    expect(jesseAccounts.rows).toHaveLength(0)

    const legacySessions = await client.execute(`SELECT id FROM user_session`)
    expect(legacySessions.rows).toHaveLength(0)
  })

  test('rotating invite_token_hash for an unclaimed Player invalidates the old token and allows claiming with the rotated token', async () => {
    const { jesseInvite } = await seedLaunchFixture(client)
    const rotatedInvite = await createInviteToken('lg-1:u-jesse')

    await client.execute({
      sql: `UPDATE player SET invite_token_hash = ? WHERE id = 'lg-1:u-jesse'`,
      args: [rotatedInvite.secretHash],
    })

    // Old token is now rejected as used
    expect(await resolveInvite(client, jesseInvite.token, { authInstance: auth })).toEqual({
      status: 'used',
      leagueName: 'Manning men',
      ownerName: 'Vic',
    })
    expect(
      await claimViaInvite(client, auth, {
        rawToken: jesseInvite.token,
        displayName: 'Jesse',
        email: 'jesse@example.com',
        username: 'jesse_rotated',
        password: 'CorrectHorseBattery1!',
      }),
    ).toEqual({
      status: 'used',
      leagueName: 'Manning men',
      ownerName: 'Vic',
    })

    // Rotated token resolves as fresh and claims cleanly
    expect(await resolveInvite(client, rotatedInvite.token, { authInstance: auth })).toEqual({
      status: 'fresh',
      leagueId: 'lg-1',
      leagueName: 'Manning men',
      ownerName: 'Vic',
      playerId: 'lg-1:u-jesse',
      displayName: 'Jesse',
    })

    const claimed = await claimViaInvite(client, auth, {
      rawToken: rotatedInvite.token,
      displayName: 'Jesse Rotated',
      email: 'jesse@example.com',
      username: 'jesse_rotated',
      password: 'CorrectHorseBattery1!',
    })
    expect(claimed.status).toBe('entered')
  })
})
