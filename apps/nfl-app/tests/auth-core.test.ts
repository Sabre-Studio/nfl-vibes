import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClient, type Client } from '@libsql/client'
import { hashPassword } from 'better-auth/crypto'

import { loadAdminSession } from '../src/lib/admin-picks'
import { createAuth, SESSION_EXPIRES_IN_SECONDS, type AuthInstance } from '../src/lib/auth'
import { AUTH_COOKIE_NAME } from '../src/lib/auth-cookie'
import { sha256Hex } from '../src/lib/invite-token'
import { loadLeagueSession } from '../src/lib/league-session'
import { pushSchema, seedLaunchFixture } from './helpers/db-fixture'

let tmpDir: string
let db: Client
let auth: AuthInstance

const TEST_SECRET = 'test-better-auth-secret-minimum-32-chars-long'
const TEST_BASE_URL = 'http://localhost:3000'

function extractCookieHeader(response: Response): string {
  const setCookies = response.headers.getSetCookie()
  return setCookies.map((c) => c.split(';')[0]!).join('; ')
}

async function claimUserWithPassword(
  client: Client,
  input: {
    userId: string
    email: string
    username: string
    displayUsername?: string
    password: string
    isAdmin?: boolean
  },
) {
  const hashedPassword = await hashPassword(input.password)
  await client.execute({
    sql: `UPDATE user
          SET email = ?, email_verified = 1, username = ?, display_username = ?, is_admin = ?
          WHERE id = ?`,
    args: [
      input.email,
      input.username.toLowerCase(),
      input.displayUsername ?? input.username,
      input.isAdmin ? 1 : 0,
      input.userId,
    ],
  })
  await client.execute({
    sql: `INSERT INTO account (id, account_id, provider_id, user_id, password)
          VALUES (?, ?, 'credential', ?, ?)`,
    args: [`acc-${input.userId}`, input.userId, input.userId, hashedPassword],
  })
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'nfl-vibes-auth-core-'))
  const url = `file:${join(tmpDir, 'auth-core.db')}`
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

describe('Better Auth core configuration', () => {
  test('claimed User can sign in with email + password, keeps displayName separate from username, and gets a 180-day session', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-vic',
      email: 'vic@example.com',
      username: 'vic_handle',
      displayUsername: 'Vic_Handle',
      password: 'CorrectHorseBatteryStaple1!',
      isAdmin: true,
    })

    const beforeSignIn = Date.now()
    const signInResponse = await auth.handler(
      new Request(`${TEST_BASE_URL}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'vic@example.com',
          password: 'CorrectHorseBatteryStaple1!',
        }),
      }),
    )

    expect(signInResponse.status).toBe(200)
    const cookieHeader = extractCookieHeader(signInResponse)
    expect(cookieHeader).toContain('better-auth.session_token=')

    const sessionResult = await auth.api.getSession({
      headers: new Headers({ cookie: cookieHeader }),
    })

    expect(sessionResult).not.toBeNull()
    expect(sessionResult?.user.id).toBe('u-vic')
    expect(sessionResult?.user.name).toBe('Vic')
    expect(sessionResult?.user.username).toBe('vic_handle')
    expect(sessionResult?.user.isAdmin).toBe(true)

    // Verify 180-day rolling expiration window.
    const expiresAtMs = new Date(sessionResult!.session.expiresAt).getTime()
    const expectedMs = beforeSignIn + SESSION_EXPIRES_IN_SECONDS * 1000
    expect(Math.abs(expiresAtMs - expectedMs)).toBeLessThan(60_000)
  })

  test('claimed User can sign in with username + password and explicit sign-out invalidates the session', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-jesse',
      email: 'jesse@example.com',
      username: 'jesse_picks',
      password: 'AnotherStrongPassword1!',
      isAdmin: false,
    })

    const signInResponse = await auth.handler(
      new Request(`${TEST_BASE_URL}/api/auth/sign-in/username`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'jesse_picks',
          password: 'AnotherStrongPassword1!',
        }),
      }),
    )

    expect(signInResponse.status).toBe(200)
    const cookieHeader = extractCookieHeader(signInResponse)

    const beforeSignOut = await auth.api.getSession({
      headers: new Headers({ cookie: cookieHeader }),
    })
    expect(beforeSignOut?.user.id).toBe('u-jesse')
    expect(beforeSignOut?.user.name).toBe('Jesse')
    expect(beforeSignOut?.user.isAdmin).toBe(false)

    // Sign out explicitly.
    const signOutResponse = await auth.handler(
      new Request(`${TEST_BASE_URL}/api/auth/sign-out`, {
        method: 'POST',
        headers: {
          cookie: cookieHeader,
          origin: TEST_BASE_URL,
        },
      }),
    )
    expect(signOutResponse.status).toBe(200)

    // Previous cookie must no longer resolve a session.
    const afterSignOut = await auth.api.getSession({
      headers: new Headers({ cookie: cookieHeader }),
    })
    expect(afterSignOut).toBeNull()
  })

  test('uninvited public sign-up via Better Auth is blocked by the server-side user creation guard', async () => {
    const signUpResponse = await auth.handler(
      new Request(`${TEST_BASE_URL}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Stranger',
          email: 'stranger@example.com',
          username: 'stranger',
          password: 'StrangerPassword1!',
        }),
      }),
    )

    expect(signUpResponse.status).toBe(403)

    // Confirm no new user was created in the database.
    const users = await db.execute(`SELECT id FROM user WHERE email = 'stranger@example.com'`)
    expect(users.rows).toHaveLength(0)

    // Direct API invocation is also blocked.
    await expect(
      auth.api.signUpEmail({
        body: {
          name: 'Stranger 2',
          email: 'stranger2@example.com',
          password: 'StrangerPassword2!',
        },
      }),
    ).rejects.toThrow()
  })
})

async function createLegacySession(client: Client, userId: string, rawToken: string) {
  const tokenHash = await sha256Hex(rawToken)
  await client.execute({
    sql: `INSERT INTO user_session (id, user_id, token_hash) VALUES (?, ?, ?)`,
    args: [`legacy-${userId}-${rawToken}`, userId, tokenHash],
  })
  return rawToken
}

async function signInWithEmail(email: string, password: string): Promise<string> {
  const res = await auth.handler(
    new Request(`${TEST_BASE_URL}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    }),
  )
  expect(res.status).toBe(200)
  return extractCookieHeader(res)
}

describe('Dual-read session resolution (loadLeagueSession and loadAdminSession)', () => {
  test('Better Auth session takes precedence over legacy cookie even when legacy cookie belongs to another user', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-vic',
      email: 'vic@example.com',
      username: 'vic',
      password: 'VicPassword123!',
      isAdmin: true,
    })
    const vicBaCookie = await signInWithEmail('vic@example.com', 'VicPassword123!')
    const jesseLegacyToken = await createLegacySession(db, 'u-jesse', 'jesse-legacy-token')

    const combinedHeaders = new Headers({
      cookie: `${vicBaCookie}; ${AUTH_COOKIE_NAME}=${jesseLegacyToken}`,
    })

    const leagueSession = await loadLeagueSession(db, 'lg-1', {
      headers: combinedHeaders,
      authCookie: jesseLegacyToken,
      authInstance: auth,
    })
    expect(leagueSession).toEqual({
      status: 'player',
      authMethod: 'better-auth',
      leagueId: 'lg-1',
      leagueName: 'Manning men',
      currentUser: {
        id: 'u-vic',
        displayName: 'Vic',
        isOwner: true,
      },
    })

    const adminSession = await loadAdminSession(db, {
      headers: combinedHeaders,
      authCookie: jesseLegacyToken,
      authInstance: auth,
    })
    expect(adminSession).toEqual({
      status: 'admin',
      authMethod: 'better-auth',
      currentUser: {
        id: 'u-vic',
        displayName: 'Vic',
      },
    })
  })

  test('legacy cookie works as fallback for an unclaimed User in both loadLeagueSession and loadAdminSession', async () => {
    await db.execute(`UPDATE user SET is_admin = 1 WHERE id = 'u-jesse'`)
    const jesseLegacyToken = await createLegacySession(db, 'u-jesse', 'jesse-unclaimed-token')

    const leagueSession = await loadLeagueSession(db, undefined, {
      headers: new Headers({ cookie: `${AUTH_COOKIE_NAME}=${jesseLegacyToken}` }),
      authCookie: jesseLegacyToken,
      authInstance: auth,
    })
    expect(leagueSession).toEqual({
      status: 'player',
      authMethod: 'legacy',
      leagueId: 'lg-1',
      leagueName: 'Manning men',
      currentUser: {
        id: 'u-jesse',
        displayName: 'Jesse',
        isOwner: false,
      },
    })

    const adminSession = await loadAdminSession(db, {
      headers: new Headers({ cookie: `${AUTH_COOKIE_NAME}=${jesseLegacyToken}` }),
      authCookie: jesseLegacyToken,
      authInstance: auth,
    })
    expect(adminSession).toEqual({
      status: 'admin',
      authMethod: 'legacy',
      currentUser: {
        id: 'u-jesse',
        displayName: 'Jesse',
      },
    })
  })

  test('legacy cookie is rejected once the User has claimed (has an account row)', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-vic',
      email: 'vic@example.com',
      username: 'vic',
      password: 'VicPassword123!',
      isAdmin: true,
    })
    const vicLegacyToken = await createLegacySession(db, 'u-vic', 'vic-stale-legacy-token')

    // Reject when passed via headers + authCookie.
    const leagueSession = await loadLeagueSession(db, 'lg-1', {
      headers: new Headers({ cookie: `${AUTH_COOKIE_NAME}=${vicLegacyToken}` }),
      authCookie: vicLegacyToken,
      authInstance: auth,
    })
    expect(leagueSession).toEqual({ status: 'unauthorized' })

    const adminSession = await loadAdminSession(db, {
      headers: new Headers({ cookie: `${AUTH_COOKIE_NAME}=${vicLegacyToken}` }),
      authCookie: vicLegacyToken,
      authInstance: auth,
    })
    expect(adminSession).toEqual({ status: 'unauthorized' })

    // Also reject when passed via legacy string-only signature.
    expect(await loadLeagueSession(db, 'lg-1', vicLegacyToken)).toEqual({
      status: 'unauthorized',
    })
    expect(await loadAdminSession(db, vicLegacyToken)).toEqual({ status: 'unauthorized' })
  })
})
