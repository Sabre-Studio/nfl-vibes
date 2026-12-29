import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClient, type Client } from '@libsql/client'
import { hashPassword } from 'better-auth/crypto'

import { createAuth, type AuthInstance } from '../src/lib/auth'
import {
  classifySignInIdentifier,
  loadNavSessionStatus,
  sanitizeRedirectPath,
  signInWithIdentifier,
  signOutUser,
} from '../src/lib/auth-actions'
import { AUTH_COOKIE_NAME } from '../src/lib/auth-cookie'
import { resolveAuthSession } from '../src/lib/auth-session'
import { sha256Hex } from '../src/lib/invite-token'
import { pushSchema, seedLaunchFixture } from './helpers/db-fixture'

const TEST_SECRET = 'test-better-auth-secret-minimum-32-chars-long'
const TEST_BASE_URL = 'http://localhost:3000'

let tmpDir: string
let db: Client
let auth: AuthInstance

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
  tmpDir = mkdtempSync(join(tmpdir(), 'nfl-vibes-auth-sign-in-out-'))
  const url = `file:${join(tmpDir, 'auth-sign-in-out.db')}`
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

describe('sanitizeRedirectPath', () => {
  test('allows safe relative paths and query strings', () => {
    expect(sanitizeRedirectPath('/picks')).toBe('/picks')
    expect(sanitizeRedirectPath('/standings?league=lg-1')).toBe('/standings?league=lg-1')
    expect(sanitizeRedirectPath('/admin?week=3&phase=week')).toBe('/admin?week=3&phase=week')
    expect(sanitizeRedirectPath('/')).toBe('/')
  })

  test('rejects external URLs, protocol-relative paths, javascript URLs, and empty values', () => {
    expect(sanitizeRedirectPath('https://evil.com')).toBe('/')
    expect(sanitizeRedirectPath('http://evil.com/picks')).toBe('/')
    expect(sanitizeRedirectPath('//evil.com')).toBe('/')
    expect(sanitizeRedirectPath('//evil.com/picks')).toBe('/')
    expect(sanitizeRedirectPath('/\\evil.com')).toBe('/')
    expect(sanitizeRedirectPath('javascript:alert(1)')).toBe('/')
    expect(sanitizeRedirectPath('')).toBe('/')
    expect(sanitizeRedirectPath('   ')).toBe('/')
    expect(sanitizeRedirectPath(undefined)).toBe('/')
    expect(sanitizeRedirectPath(null)).toBe('/')
    expect(sanitizeRedirectPath('/login')).toBe('/')
    expect(sanitizeRedirectPath('/login?redirect=/picks')).toBe('/')
  })
})

describe('classifySignInIdentifier and signInWithIdentifier', () => {
  test('classifies email vs username identifiers', () => {
    expect(classifySignInIdentifier(' vic@example.com ')).toEqual({
      kind: 'email',
      email: 'vic@example.com',
    })
    expect(classifySignInIdentifier(' jesse_picks ')).toEqual({
      kind: 'username',
      username: 'jesse_picks',
    })
    expect(classifySignInIdentifier('   ')).toBeNull()
  })

  test('signs in with email + password and preserves displayName separately from username', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-vic',
      email: 'vic@example.com',
      username: 'vic_handle',
      displayUsername: 'Vic_Handle',
      password: 'CorrectHorseBatteryStaple1!',
      isAdmin: true,
    })

    const result = await signInWithIdentifier(auth, {
      identifier: 'vic@example.com',
      password: 'CorrectHorseBatteryStaple1!',
    })

    expect(result.status).toBe('authenticated')
    if (result.status !== 'authenticated') return
    expect(result.user.id).toBe('u-vic')
    expect(result.user.displayName).toBe('Vic')
    expect(result.user.username).toBe('vic_handle')
    expect(result.cookieHeader).toContain('better-auth.session_token=')

    const resolved = await resolveAuthSession(db, {
      headers: new Headers({ cookie: result.cookieHeader }),
      authInstance: auth,
    })
    expect(resolved).toEqual({
      status: 'authenticated',
      authMethod: 'better-auth',
      user: {
        id: 'u-vic',
        displayName: 'Vic',
        isAdmin: true,
      },
    })
  })

  test('signs in with username + password and preserves displayName separately from username', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-jesse',
      email: 'jesse@example.com',
      username: 'jesse_picks',
      displayUsername: 'Jesse_Picks',
      password: 'AnotherStrongPassword1!',
      isAdmin: false,
    })

    const result = await signInWithIdentifier(auth, {
      identifier: 'jesse_picks',
      password: 'AnotherStrongPassword1!',
    })

    expect(result.status).toBe('authenticated')
    if (result.status !== 'authenticated') return
    expect(result.user.id).toBe('u-jesse')
    expect(result.user.displayName).toBe('Jesse')
    expect(result.user.username).toBe('jesse_picks')
  })

  test('rejects wrong password without establishing a session', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-vic',
      email: 'vic@example.com',
      username: 'vic_handle',
      password: 'CorrectHorseBatteryStaple1!',
    })

    const wrongEmailPass = await signInWithIdentifier(auth, {
      identifier: 'vic@example.com',
      password: 'WrongPassword123!',
    })
    expect(wrongEmailPass.status).toBe('invalid_credentials')

    const wrongUsernamePass = await signInWithIdentifier(auth, {
      identifier: 'vic_handle',
      password: 'WrongPassword123!',
    })
    expect(wrongUsernamePass.status).toBe('invalid_credentials')
  })
})

describe('signOutUser and loadNavSessionStatus', () => {
  test('revokes an active Better Auth session on sign-out', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-vic',
      email: 'vic@example.com',
      username: 'vic_handle',
      password: 'CorrectHorseBatteryStaple1!',
      isAdmin: true,
    })

    const signIn = await signInWithIdentifier(auth, {
      identifier: 'vic@example.com',
      password: 'CorrectHorseBatteryStaple1!',
    })
    expect(signIn.status).toBe('authenticated')
    if (signIn.status !== 'authenticated') return

    const headers = new Headers({ cookie: signIn.cookieHeader })

    expect(
      await loadNavSessionStatus(db, {
        headers,
        authInstance: auth,
      }),
    ).toEqual({
      isAuthenticated: true,
      isAdmin: true,
      authMethod: 'better-auth',
      displayName: 'Vic',
    })

    let clearedLegacy = false
    const result = await signOutUser(
      db,
      { headers, authInstance: auth },
      {
        clearLegacyCookie: () => {
          clearedLegacy = true
        },
      },
    )

    expect(result.status).toBe('signed_out')
    expect(result.revokedBetterAuth).toBe(true)
    expect(clearedLegacy).toBe(false)

    const afterSignOut = await resolveAuthSession(db, {
      headers,
      authInstance: auth,
    })
    expect(afterSignOut).toEqual({ status: 'unauthenticated' })
  })

  test('deletes legacy user_session row and clears legacy cookie on sign-out', async () => {
    const rawLegacyToken = 'legacy-sign-out-token-jesse'
    const tokenHash = await sha256Hex(rawLegacyToken)
    await db.execute({
      sql: `INSERT INTO user_session (id, user_id, token_hash) VALUES (?, ?, ?)`,
      args: ['us-sign-out-jesse', 'u-jesse', tokenHash],
    })

    expect(
      await loadNavSessionStatus(db, {
        authCookie: rawLegacyToken,
        authInstance: auth,
      }),
    ).toEqual({
      isAuthenticated: true,
      isAdmin: false,
      authMethod: 'legacy',
      displayName: 'Jesse',
    })

    let clearedLegacy = false
    const result = await signOutUser(
      db,
      {
        headers: new Headers({ cookie: `${AUTH_COOKIE_NAME}=${rawLegacyToken}` }),
        authCookie: rawLegacyToken,
        authInstance: auth,
      },
      {
        clearLegacyCookie: () => {
          clearedLegacy = true
        },
      },
    )

    expect(result.status).toBe('signed_out')
    expect(result.revokedLegacySession).toBe(true)
    expect(result.clearedLegacyCookie).toBe(true)
    expect(clearedLegacy).toBe(true)

    const remaining = await db.execute({
      sql: `SELECT id FROM user_session WHERE token_hash = ?`,
      args: [tokenHash],
    })
    expect(remaining.rows).toHaveLength(0)

    const afterSignOut = await resolveAuthSession(db, {
      authCookie: rawLegacyToken,
      authInstance: auth,
    })
    expect(afterSignOut).toEqual({ status: 'unauthenticated' })

    expect(
      await loadNavSessionStatus(db, {
        authCookie: rawLegacyToken,
        authInstance: auth,
      }),
    ).toEqual({
      isAuthenticated: false,
      isAdmin: false,
      authMethod: null,
      displayName: null,
    })
  })

  test('revokes both Better Auth session and legacy cookie when both are present', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-vic',
      email: 'vic@example.com',
      username: 'vic_handle',
      password: 'CorrectHorseBatteryStaple1!',
      isAdmin: true,
    })

    const signIn = await signInWithIdentifier(auth, {
      identifier: 'vic@example.com',
      password: 'CorrectHorseBatteryStaple1!',
    })
    expect(signIn.status).toBe('authenticated')
    if (signIn.status !== 'authenticated') return

    const rawLegacyToken = 'legacy-cookie-alongside-better-auth'
    const tokenHash = await sha256Hex(rawLegacyToken)
    await db.execute({
      sql: `INSERT INTO user_session (id, user_id, token_hash) VALUES (?, ?, ?)`,
      args: ['us-both-vic', 'u-vic', tokenHash],
    })

    const combinedCookie = `${signIn.cookieHeader}; ${AUTH_COOKIE_NAME}=${rawLegacyToken}`
    let clearedLegacy = false

    const result = await signOutUser(
      db,
      {
        headers: new Headers({ cookie: combinedCookie }),
        authCookie: rawLegacyToken,
        authInstance: auth,
      },
      {
        clearLegacyCookie: () => {
          clearedLegacy = true
        },
      },
    )

    expect(result).toEqual({
      status: 'signed_out',
      revokedBetterAuth: true,
      revokedLegacySession: true,
      clearedLegacyCookie: true,
    })
    expect(clearedLegacy).toBe(true)

    const afterSignOut = await resolveAuthSession(db, {
      headers: new Headers({ cookie: combinedCookie }),
      authCookie: rawLegacyToken,
      authInstance: auth,
    })
    expect(afterSignOut).toEqual({ status: 'unauthenticated' })
  })
})
