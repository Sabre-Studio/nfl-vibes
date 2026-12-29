import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClient, type Client } from '@libsql/client'
import { hashPassword } from 'better-auth/crypto'

import { addCredentialFallback, loadAccountSettings } from '../src/lib/account-settings'
import { createAuth, type AuthInstance } from '../src/lib/auth'
import { signInWithIdentifier } from '../src/lib/auth-actions'
import { sha256Hex } from '../src/lib/invite-token'
import { pushSchema, seedLaunchFixture } from './helpers/db-fixture'

let tmpDir: string
let db: Client
let auth: AuthInstance

const TEST_SECRET = 'test-better-auth-secret-minimum-32-chars-long'
const TEST_BASE_URL = 'http://localhost:3000'
const TEST_DISCORD_CLIENT_ID = 'discord-test-client-id'
const TEST_DISCORD_CLIENT_SECRET = 'discord-test-client-secret'

const originalFetch = globalThis.fetch

type MockDiscordProfile = {
  id: string
  username: string
  global_name?: string | null
  email?: string | null
  verified?: boolean
  avatar?: string | null
}

function createDiscordFetchStub(profile: MockDiscordProfile): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url

    if (url === 'https://discord.com/api/oauth2/token') {
      expect(init?.method?.toUpperCase()).toBe('POST')
      return new Response(
        JSON.stringify({
          access_token: 'discord-access-token-123',
          token_type: 'Bearer',
          expires_in: 604800,
          refresh_token: 'discord-refresh-token-456',
          scope: 'identify email',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (
      url === 'https://discord.com/api/users/@me' ||
      url === 'https://discord.com/api/users/%40me'
    ) {
      const authHeader = new Headers(init?.headers).get('authorization')
      expect(authHeader).toBe('Bearer discord-access-token-123')
      return new Response(
        JSON.stringify({
          id: profile.id,
          username: profile.username,
          discriminator: '0',
          global_name: profile.global_name ?? profile.username,
          email: profile.email ?? null,
          verified: profile.verified ?? false,
          avatar: profile.avatar ?? null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    throw new Error(`Unexpected external fetch URL in Discord test: ${url}`)
  }) as typeof fetch
}

function extractCookieHeader(response: Response): string {
  const setCookies = response.headers.getSetCookie()
  return setCookies
    .map((c) => c.split(';')[0]!)
    .filter(Boolean)
    .join('; ')
}

function mergeCookieHeaders(...headers: string[]): string {
  const map = new Map<string, string>()
  for (const header of headers) {
    if (!header) continue
    for (const part of header.split(';')) {
      const trimmed = part.trim()
      const eq = trimmed.indexOf('=')
      if (eq <= 0) continue
      map.set(trimmed.slice(0, eq).trim(), trimmed)
    }
  }
  return Array.from(map.values()).join('; ')
}

async function runBetterAuthDiscordSignIn(authInstance: AuthInstance): Promise<Response> {
  const initRes = await authInstance.handler(
    new Request(`${TEST_BASE_URL}/api/auth/sign-in/social`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: TEST_BASE_URL,
      },
      body: JSON.stringify({
        provider: 'discord',
        callbackURL: '/',
        errorCallbackURL: '/login?error=discord_auth_failed',
      }),
    }),
  )
  expect(initRes.status).toBe(200)
  const initBody = (await initRes.json()) as { url: string }
  const authorizeUrl = new URL(initBody.url)
  const state = authorizeUrl.searchParams.get('state')
  expect(state).toBeTruthy()

  const initCookies = extractCookieHeader(initRes)

  return authInstance.handler(
    new Request(
      `${TEST_BASE_URL}/api/auth/callback/discord?code=test-oauth-code&state=${encodeURIComponent(state!)}`,
      {
        method: 'GET',
        headers: initCookies ? { cookie: initCookies } : undefined,
      },
    ),
  )
}

async function runBetterAuthLinkDiscord(
  authInstance: AuthInstance,
  sessionCookieHeader: string,
): Promise<Response> {
  const initRes = await authInstance.handler(
    new Request(`${TEST_BASE_URL}/api/auth/link-social`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: TEST_BASE_URL,
        cookie: sessionCookieHeader,
      },
      body: JSON.stringify({
        provider: 'discord',
        callbackURL: '/account?linked=discord',
        errorCallbackURL: '/account?error=discord_link_failed',
      }),
    }),
  )
  expect(initRes.status).toBe(200)
  const initBody = (await initRes.json()) as { url: string }
  const authorizeUrl = new URL(initBody.url)
  const state = authorizeUrl.searchParams.get('state')
  expect(state).toBeTruthy()

  const mergedCookies = mergeCookieHeaders(sessionCookieHeader, extractCookieHeader(initRes))

  return authInstance.handler(
    new Request(
      `${TEST_BASE_URL}/api/auth/callback/discord?code=test-link-code&state=${encodeURIComponent(state!)}`,
      {
        method: 'GET',
        headers: { cookie: mergedCookies },
      },
    ),
  )
}

async function claimUserWithPassword(
  client: Client,
  input: {
    userId: string
    email: string
    username: string
    password: string
    isAdmin?: boolean
  },
) {
  const hashedPassword = await hashPassword(input.password)
  await client.execute({
    sql: `UPDATE user
          SET email = ?, email_verified = 0, username = ?, display_username = ?, is_admin = ?
          WHERE id = ?`,
    args: [
      input.email.toLowerCase(),
      input.username.toLowerCase(),
      input.username,
      input.isAdmin ? 1 : 0,
      input.userId,
    ],
  })
  await client.execute({
    sql: `INSERT INTO account (id, account_id, provider_id, user_id, password)
          VALUES (?, ?, 'credential', ?, ?)`,
    args: [`acc-cred-${input.userId}`, input.userId, input.userId, hashedPassword],
  })
}

async function linkDiscordAccount(
  client: Client,
  input: { userId: string; discordId: string; email?: string | null },
) {
  if (input.email !== undefined) {
    await client.execute({
      sql: `UPDATE user SET email = ?, email_verified = ? WHERE id = ?`,
      args: [input.email ? input.email.toLowerCase() : null, input.email ? 1 : 0, input.userId],
    })
  }
  await client.execute({
    sql: `INSERT INTO account (id, account_id, provider_id, user_id, scope)
          VALUES (?, ?, 'discord', ?, 'identify email')`,
    args: [`acc-discord-${input.userId}`, input.discordId, input.userId],
  })
}

async function createLegacySessionCookie(client: Client, userId: string): Promise<string> {
  const rawToken = `legacy-token-${userId}-${crypto.randomUUID()}`
  const hash = await sha256Hex(rawToken)
  await client.execute({
    sql: `INSERT INTO user_session (id, user_id, token_hash) VALUES (?, ?, ?)`,
    args: [`sess-${crypto.randomUUID()}`, userId, hash],
  })
  return rawToken
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'nfl-vibes-account-settings-'))
  const url = `file:${join(tmpDir, 'account-settings.db')}`
  await pushSchema(url)
  db = createClient({ url })
  auth = createAuth(db, {
    baseURL: TEST_BASE_URL,
    secret: TEST_SECRET,
    includeTanStackCookies: false,
    discord: {
      clientId: TEST_DISCORD_CLIENT_ID,
      clientSecret: TEST_DISCORD_CLIENT_SECRET,
    },
  })
}, 60_000)

afterAll(() => {
  globalThis.fetch = originalFetch
  db.close()
  rmSync(tmpDir, { recursive: true, force: true })
})

beforeEach(async () => {
  await seedLaunchFixture(db)
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('loadAccountSettings', () => {
  test('returns unauthenticated when no session is present', async () => {
    const result = await loadAccountSettings(db, { authInstance: auth })
    expect(result).toEqual({ status: 'unauthenticated' })
  })

  test('returns unclaimed for a legacy-session User', async () => {
    const legacyCookie = await createLegacySessionCookie(db, 'u-vic')
    const result = await loadAccountSettings(db, {
      authCookie: legacyCookie,
      authInstance: auth,
    })
    expect(result).toEqual({ status: 'unclaimed' })
  })

  test('returns ok with accurate provider flags for a credential-only claimed User', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-vic',
      email: 'vic@example.com',
      username: 'VicTantillo',
      password: 'Password123!',
      isAdmin: true,
    })

    const signedIn = await signInWithIdentifier(auth, {
      identifier: 'vic@example.com',
      password: 'Password123!',
    })
    expect(signedIn.status).toBe('authenticated')
    if (signedIn.status !== 'authenticated') throw new Error('expected authenticated')

    const result = await loadAccountSettings(db, {
      headers: new Headers({ cookie: signedIn.cookieHeader }),
      authInstance: auth,
    })

    expect(result).toEqual({
      status: 'ok',
      user: {
        id: 'u-vic',
        displayName: 'Vic',
        email: 'vic@example.com',
        username: 'victantillo',
        displayUsername: 'VicTantillo',
        isAdmin: true,
      },
      providers: {
        hasPassword: true,
        hasDiscord: false,
        discordAccountId: null,
      },
    })
  })

  test('returns ok with both flags when User has credential and Discord linked', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-vic',
      email: 'vic@example.com',
      username: 'vic',
      password: 'Password123!',
    })
    await linkDiscordAccount(db, {
      userId: 'u-vic',
      discordId: '100000000000000101',
    })

    const signedIn = await signInWithIdentifier(auth, {
      identifier: 'vic',
      password: 'Password123!',
    })
    expect(signedIn.status).toBe('authenticated')
    if (signedIn.status !== 'authenticated') throw new Error('expected authenticated')

    const result = await loadAccountSettings(db, {
      headers: new Headers({ cookie: signedIn.cookieHeader }),
      authInstance: auth,
    })

    expect(result).toEqual({
      status: 'ok',
      user: {
        id: 'u-vic',
        displayName: 'Vic',
        email: 'vic@example.com',
        username: 'vic',
        displayUsername: 'vic',
        isAdmin: false,
      },
      providers: {
        hasPassword: true,
        hasDiscord: true,
        discordAccountId: '100000000000000101',
      },
    })
  })
})

describe('explicit Discord linking with a different email', () => {
  test('links Discord with a completely different email to the same User and preserves both sign-in methods', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-vic',
      email: 'vic@example.com',
      username: 'vic_user',
      password: 'Password123!',
    })

    const usersBefore = await db.execute(`SELECT COUNT(*) as cnt FROM user`)

    const signedIn = await signInWithIdentifier(auth, {
      identifier: 'vic@example.com',
      password: 'Password123!',
    })
    expect(signedIn.status).toBe('authenticated')
    if (signedIn.status !== 'authenticated') throw new Error('expected authenticated')

    globalThis.fetch = createDiscordFetchStub({
      id: '100000000000000777',
      username: 'vic_alt_discord',
      email: 'vic.discord@other.dev',
      verified: true,
    })

    const linkRes = await runBetterAuthLinkDiscord(auth, signedIn.cookieHeader)
    expect(linkRes.status).toBe(302)
    expect(linkRes.headers.get('location')).toBe('/account?linked=discord')

    // No duplicate User created
    const usersAfter = await db.execute(`SELECT COUNT(*) as cnt FROM user`)
    expect(usersAfter.rows[0]!.cnt).toBe(usersBefore.rows[0]!.cnt)

    // loadAccountSettings reports both providers and untouched email/displayName
    const settings = await loadAccountSettings(db, {
      headers: new Headers({ cookie: signedIn.cookieHeader }),
      authInstance: auth,
    })
    expect(settings).toEqual({
      status: 'ok',
      user: {
        id: 'u-vic',
        displayName: 'Vic',
        email: 'vic@example.com',
        username: 'vic_user',
        displayUsername: 'vic_user',
        isAdmin: false,
      },
      providers: {
        hasPassword: true,
        hasDiscord: true,
        discordAccountId: '100000000000000777',
      },
    })

    // User can still sign in with Discord
    const discordSignInRes = await runBetterAuthDiscordSignIn(auth)
    expect(discordSignInRes.status).toBe(302)
    expect(discordSignInRes.headers.get('location')).toBe('/')
    const discordSession = await auth.api.getSession({
      headers: new Headers({ cookie: extractCookieHeader(discordSignInRes) }),
    })
    expect(discordSession?.user.id).toBe('u-vic')

    // User can still sign in with email + password
    const emailSignIn = await signInWithIdentifier(auth, {
      identifier: 'vic@example.com',
      password: 'Password123!',
    })
    expect(emailSignIn.status).toBe('authenticated')
    if (emailSignIn.status === 'authenticated') {
      expect(emailSignIn.user.id).toBe('u-vic')
    }

    // User can still sign in with username + password
    const usernameSignIn = await signInWithIdentifier(auth, {
      identifier: 'vic_user',
      password: 'Password123!',
    })
    expect(usernameSignIn.status).toBe('authenticated')
    if (usernameSignIn.status === 'authenticated') {
      expect(usernameSignIn.user.id).toBe('u-vic')
    }
  })
})

describe('addCredentialFallback', () => {
  async function signInAsDiscordUser(input: {
    userId: string
    discordId: string
    email: string | null
  }): Promise<string> {
    await linkDiscordAccount(db, {
      userId: input.userId,
      discordId: input.discordId,
      email: input.email,
    })

    globalThis.fetch = createDiscordFetchStub({
      id: input.discordId,
      username: `discord_${input.userId}`,
      email: input.email,
      verified: Boolean(input.email),
    })

    const callbackRes = await runBetterAuthDiscordSignIn(auth)
    expect(callbackRes.status).toBe(302)
    const cookieHeader = extractCookieHeader(callbackRes)
    expect(cookieHeader).toContain('better-auth.session_token=')
    return cookieHeader
  }

  test('adds Username + password fallback to a Discord-claimed User without disturbing Display Name, email, or Discord account', async () => {
    const discordSessionCookie = await signInAsDiscordUser({
      userId: 'u-vic',
      discordId: '100000000000000201',
      email: 'vic.discord@example.com',
    })

    const res = await addCredentialFallback(
      db,
      {
        headers: new Headers({ cookie: discordSessionCookie }),
        authInstance: auth,
      },
      {
        username: 'Vic_Fallback',
        password: 'StrongPassword123!',
        // Passing an email when user already has one must preserve existing email untouched
        email: 'ignored@other.com',
        authInstance: auth,
      },
    )

    expect(res).toEqual({
      status: 'ok',
      userId: 'u-vic',
      username: 'vic_fallback',
      displayUsername: 'Vic_Fallback',
      email: 'vic.discord@example.com',
    })

    // Account settings now shows both methods and untouched Display Name / email
    const settings = await loadAccountSettings(db, {
      headers: new Headers({ cookie: discordSessionCookie }),
      authInstance: auth,
    })
    expect(settings).toEqual({
      status: 'ok',
      user: {
        id: 'u-vic',
        displayName: 'Vic',
        email: 'vic.discord@example.com',
        username: 'vic_fallback',
        displayUsername: 'Vic_Fallback',
        isAdmin: false,
      },
      providers: {
        hasPassword: true,
        hasDiscord: true,
        discordAccountId: '100000000000000201',
      },
    })

    // Sign in with Username + password
    const usernameSignIn = await signInWithIdentifier(auth, {
      identifier: 'Vic_Fallback',
      password: 'StrongPassword123!',
    })
    expect(usernameSignIn.status).toBe('authenticated')
    if (usernameSignIn.status === 'authenticated') {
      expect(usernameSignIn.user.id).toBe('u-vic')
    }

    // Sign in with Email + password
    const emailSignIn = await signInWithIdentifier(auth, {
      identifier: 'vic.discord@example.com',
      password: 'StrongPassword123!',
    })
    expect(emailSignIn.status).toBe('authenticated')
    if (emailSignIn.status === 'authenticated') {
      expect(emailSignIn.user.id).toBe('u-vic')
    }

    // Sign in with Discord still works
    const discordSignInRes = await runBetterAuthDiscordSignIn(auth)
    expect(discordSignInRes.status).toBe(302)
    expect(discordSignInRes.headers.get('location')).toBe('/')
    const discordSession = await auth.api.getSession({
      headers: new Headers({ cookie: extractCookieHeader(discordSignInRes) }),
    })
    expect(discordSession?.user.id).toBe('u-vic')
  })

  test('requires and validates a unique email when the User has no email yet', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-jesse',
      email: 'taken@example.com',
      username: 'jesse_user',
      password: 'Password123!',
    })

    const discordSessionCookie = await signInAsDiscordUser({
      userId: 'u-vic',
      discordId: '100000000000000202',
      email: 'temp@example.com',
    })
    // Simulate a Discord-claimed User whose email is null
    await db.execute({
      sql: `UPDATE user SET email = NULL, email_verified = 0 WHERE id = ?`,
      args: ['u-vic'],
    })

    const missingEmail = await addCredentialFallback(
      db,
      { headers: new Headers({ cookie: discordSessionCookie }), authInstance: auth },
      { username: 'vic_no_email', password: 'StrongPassword123!', authInstance: auth },
    )
    expect(missingEmail.status).toBe('invalid_email')

    const takenEmail = await addCredentialFallback(
      db,
      { headers: new Headers({ cookie: discordSessionCookie }), authInstance: auth },
      {
        username: 'vic_no_email',
        password: 'StrongPassword123!',
        email: 'TAKEN@example.com',
        authInstance: auth,
      },
    )
    expect(takenEmail.status).toBe('email_taken')

    // Confirm no credential account was created
    const accountsBefore = await db.execute({
      sql: `SELECT provider_id FROM account WHERE user_id = ?`,
      args: ['u-vic'],
    })
    expect(accountsBefore.rows.map((r) => r.provider_id)).toEqual(['discord'])

    const okRes = await addCredentialFallback(
      db,
      { headers: new Headers({ cookie: discordSessionCookie }), authInstance: auth },
      {
        username: 'vic_no_email',
        password: 'StrongPassword123!',
        email: 'Vic.New@Example.com',
        authInstance: auth,
      },
    )
    expect(okRes).toEqual({
      status: 'ok',
      userId: 'u-vic',
      username: 'vic_no_email',
      displayUsername: 'vic_no_email',
      email: 'vic.new@example.com',
    })

    const emailSignIn = await signInWithIdentifier(auth, {
      identifier: 'vic.new@example.com',
      password: 'StrongPassword123!',
    })
    expect(emailSignIn.status).toBe('authenticated')
  })

  test('rejects duplicate username, invalid username, weak password, already-has-password, legacy, and unauthenticated callers without mutating DB', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-jesse',
      email: 'jesse@example.com',
      username: 'JesseTaken',
      password: 'Password123!',
    })

    // Unauthenticated
    const unauth = await addCredentialFallback(
      db,
      { authInstance: auth },
      { username: 'fresh_user', password: 'StrongPassword123!', authInstance: auth },
    )
    expect(unauth.status).toBe('unauthenticated')

    // Legacy session (u-vic is still unclaimed here)
    const legacyCookie = await createLegacySessionCookie(db, 'u-vic')
    const legacy = await addCredentialFallback(
      db,
      { authCookie: legacyCookie, authInstance: auth },
      { username: 'fresh_user', password: 'StrongPassword123!', authInstance: auth },
    )
    expect(legacy.status).toBe('unclaimed')

    // Already has password
    const jesseSignedIn = await signInWithIdentifier(auth, {
      identifier: 'jesse@example.com',
      password: 'Password123!',
    })
    expect(jesseSignedIn.status).toBe('authenticated')
    if (jesseSignedIn.status !== 'authenticated') throw new Error('expected authenticated')

    const alreadyHas = await addCredentialFallback(
      db,
      { headers: new Headers({ cookie: jesseSignedIn.cookieHeader }), authInstance: auth },
      { username: 'new_jesse', password: 'StrongPassword123!', authInstance: auth },
    )
    expect(alreadyHas.status).toBe('already_has_password')

    // Discord-only user for validation & duplicate checks
    const vicCookie = await signInAsDiscordUser({
      userId: 'u-vic',
      discordId: '100000000000000203',
      email: 'vic@example.com',
    })

    const dupUsername = await addCredentialFallback(
      db,
      { headers: new Headers({ cookie: vicCookie }), authInstance: auth },
      { username: 'jessetaken', password: 'StrongPassword123!', authInstance: auth },
    )
    expect(dupUsername.status).toBe('username_taken')

    const shortUsername = await addCredentialFallback(
      db,
      { headers: new Headers({ cookie: vicCookie }), authInstance: auth },
      { username: 'ab', password: 'StrongPassword123!', authInstance: auth },
    )
    expect(shortUsername.status).toBe('invalid_username')

    const badCharsUsername = await addCredentialFallback(
      db,
      { headers: new Headers({ cookie: vicCookie }), authInstance: auth },
      { username: 'vic-bad!', password: 'StrongPassword123!', authInstance: auth },
    )
    expect(badCharsUsername.status).toBe('invalid_username')

    const weakPassword = await addCredentialFallback(
      db,
      { headers: new Headers({ cookie: vicCookie }), authInstance: auth },
      { username: 'valid_vic', password: 'short', authInstance: auth },
    )
    expect(weakPassword.status).toBe('invalid_password')

    // Confirm u-vic was NOT mutated
    const vicRow = await db.execute({
      sql: `SELECT username, display_username, display_name, email FROM user WHERE id = ?`,
      args: ['u-vic'],
    })
    expect(vicRow.rows[0]).toEqual({
      username: null,
      display_username: null,
      display_name: 'Vic',
      email: 'vic@example.com',
    })
    const vicAccounts = await db.execute({
      sql: `SELECT provider_id FROM account WHERE user_id = ?`,
      args: ['u-vic'],
    })
    expect(vicAccounts.rows.map((r) => r.provider_id)).toEqual(['discord'])
  })
})
