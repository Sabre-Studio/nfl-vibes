import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClient, type Client } from '@libsql/client'
import { hashPassword } from 'better-auth/crypto'

import { loadAdminSession } from '../src/lib/admin-picks'
import { createAuth, type AuthInstance } from '../src/lib/auth'
import { AUTH_COOKIE_NAME } from '../src/lib/auth-cookie'
import {
  cancelDiscordClaim,
  completeDiscordClaim,
  DISCORD_CLAIM_NONCE_COOKIE_NAME,
  resolveCallbackOrigin,
  startInAppDiscordClaim,
  startInviteDiscordClaim,
} from '../src/lib/discord-claim'
import { resolveInvite } from '../src/lib/invite-entry'
import { createInviteToken, sha256Hex } from '../src/lib/invite-token'
import { loadLeagueSession } from '../src/lib/league-session'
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
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url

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
  return setCookies.map((c) => c.split(';')[0]!).filter(Boolean).join('; ')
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
  input: { userId: string; discordId: string; email?: string },
) {
  if (input.email) {
    await client.execute({
      sql: `UPDATE user SET email = ?, email_verified = 1 WHERE id = ?`,
      args: [input.email.toLowerCase(), input.userId],
    })
  }
  await client.execute({
    sql: `INSERT INTO account (id, account_id, provider_id, user_id, scope)
          VALUES (?, ?, 'discord', ?, 'identify email')`,
    args: [`acc-discord-${input.userId}`, input.discordId, input.userId],
  })
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'nfl-vibes-discord-oauth-'))
  const url = `file:${join(tmpDir, 'discord-oauth.db')}`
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

describe('Better Auth Discord OAuth sign-in and account linking', () => {
  test('uninvited visitor attempting Discord sign-in is rejected without creating User or Account', async () => {
    const usersBefore = await db.execute(`SELECT COUNT(*) as cnt FROM user`)
    const accountsBefore = await db.execute(`SELECT COUNT(*) as cnt FROM account`)

    globalThis.fetch = createDiscordFetchStub({
      id: '100000000000000999',
      username: 'stranger',
      email: 'stranger@example.com',
      verified: true,
    })

    const callbackRes = await runBetterAuthDiscordSignIn(auth)
    const location = callbackRes.headers.get('location') ?? ''
    expect(location).toContain('/login')
    expect(location).toContain('error=')

    const cookieHeader = extractCookieHeader(callbackRes)
    expect(cookieHeader).not.toContain('better-auth.session_token=')

    const usersAfter = await db.execute(`SELECT COUNT(*) as cnt FROM user`)
    const accountsAfter = await db.execute(`SELECT COUNT(*) as cnt FROM account`)
    expect(usersAfter.rows[0]!.cnt).toBe(usersBefore.rows[0]!.cnt)
    expect(accountsAfter.rows[0]!.cnt).toBe(accountsBefore.rows[0]!.cnt)
  })

  test('claimed User with linked Discord signs in via Better Auth Discord OAuth and gets a valid session', async () => {
    await linkDiscordAccount(db, {
      userId: 'u-vic',
      discordId: '100000000000000101',
      email: 'vic@example.com',
    })

    globalThis.fetch = createDiscordFetchStub({
      id: '100000000000000101',
      username: 'vic_discord',
      email: 'vic@example.com',
      verified: true,
    })

    const callbackRes = await runBetterAuthDiscordSignIn(auth)
    expect(callbackRes.status).toBe(302)
    expect(callbackRes.headers.get('location')).toBe('/')

    const cookieHeader = extractCookieHeader(callbackRes)
    expect(cookieHeader).toContain('better-auth.session_token=')

    const session = await auth.api.getSession({
      headers: new Headers({ cookie: cookieHeader }),
    })
    expect(session).not.toBeNull()
    expect(session?.user.id).toBe('u-vic')
    expect(session?.user.name).toBe('Vic')
  })

  test('claimed email+password User auto-links Discord on /login when Discord returns a matching verified email', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-jesse',
      email: 'jesse@example.com',
      username: 'jesse_picks',
      password: 'JesseStrongPassword1!',
    })
    const usersBefore = await db.execute(`SELECT COUNT(*) as cnt FROM user`)

    globalThis.fetch = createDiscordFetchStub({
      id: '100000000000000202',
      username: 'jesse_discord',
      email: 'jesse@example.com',
      verified: true,
    })

    const callbackRes = await runBetterAuthDiscordSignIn(auth)
    expect(callbackRes.status).toBe(302)
    expect(callbackRes.headers.get('location')).toBe('/')

    const cookieHeader = extractCookieHeader(callbackRes)
    const session = await auth.api.getSession({
      headers: new Headers({ cookie: cookieHeader }),
    })
    expect(session).not.toBeNull()
    expect(session?.user.id).toBe('u-jesse')
    expect(session?.user.name).toBe('Jesse')

    // No duplicate User created.
    const usersAfter = await db.execute(`SELECT COUNT(*) as cnt FROM user`)
    expect(usersAfter.rows[0]!.cnt).toBe(usersBefore.rows[0]!.cnt)

    // Discord account row is now linked to u-jesse.
    const discordAccounts = await db.execute({
      sql: `SELECT user_id, account_id, provider_id FROM account WHERE provider_id = 'discord' AND account_id = ?`,
      args: ['100000000000000202'],
    })
    expect(discordAccounts.rows).toHaveLength(1)
    expect(discordAccounts.rows[0]!.user_id).toBe('u-jesse')
  })

  test('claimed User is NOT auto-linked when Discord returns an unverified email', async () => {
    await claimUserWithPassword(db, {
      userId: 'u-jesse',
      email: 'jesse@example.com',
      username: 'jesse_picks',
      password: 'JesseStrongPassword1!',
    })

    globalThis.fetch = createDiscordFetchStub({
      id: '100000000000000303',
      username: 'jesse_spoof',
      email: 'jesse@example.com',
      verified: false,
    })

    const callbackRes = await runBetterAuthDiscordSignIn(auth)
    const location = callbackRes.headers.get('location') ?? ''
    expect(location).toContain('/login')
    expect(location).toContain('error=')

    const cookieHeader = extractCookieHeader(callbackRes)
    expect(cookieHeader).not.toContain('better-auth.session_token=')

    const discordAccounts = await db.execute({
      sql: `SELECT id FROM account WHERE provider_id = 'discord' AND account_id = ?`,
      args: ['100000000000000303'],
    })
    expect(discordAccounts.rows).toHaveLength(0)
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

async function seedPick(client: Client, playerId: string, pickId: string, teamId: string) {
  await client.execute({
    sql: `INSERT OR IGNORE INTO ref_team (id, short_name, name) VALUES (?, ?, ?)`,
    args: [teamId, teamId, `${teamId} Team`],
  })
  await client.execute({
    sql: `INSERT OR IGNORE INTO ref_game (id, season, week, home_team_id, away_team_id) VALUES ('g-1', 2026, 1, ?, ?)`,
    args: [teamId, teamId],
  })
  await client.execute({
    sql: `INSERT INTO pick (id, player_id, game_id, team_id) VALUES (?, ?, 'g-1', ?)`,
    args: [pickId, playerId, teamId],
  })
}

describe('Invite-gated Discord claiming (Invite Link and In-App)', () => {
  test('Invite Link Discord claim attaches Discord to existing User, preserves Picks/Players/isAdmin, issues Better Auth session, and retires Invite Link + legacy sessions', async () => {
    // Give u-jesse an invite token, a legacy session, an admin flag, and a Pick to verify preservation.
    const invite = await createInviteToken('lg-1:u-jesse')
    await db.execute({
      sql: `UPDATE player SET invite_token_hash = ? WHERE id = 'lg-1:u-jesse'`,
      args: [invite.secretHash],
    })
    await db.execute(`UPDATE user SET is_admin = 1 WHERE id = 'u-jesse'`)
    const legacyToken = await createLegacySession(db, 'u-jesse', 'jesse-old-legacy-token')
    await seedPick(db, 'lg-1:u-jesse', 'pk-jesse-1', 'BUF')

    const usersBefore = await db.execute(`SELECT COUNT(*) as cnt FROM user`)

    const startRes = await startInviteDiscordClaim(db, {
      rawToken: invite.token,
      displayName: 'Jesse Renamed',
      origin: TEST_BASE_URL,
      discordClientId: TEST_DISCORD_CLIENT_ID,
    })
    expect(startRes.status).toBe('ok')
    if (startRes.status !== 'ok') return

    const authorizeUrl = new URL(startRes.authorizeUrl)
    expect(authorizeUrl.origin).toBe('https://discord.com')
    expect(authorizeUrl.pathname).toBe('/api/oauth2/authorize')
    expect(authorizeUrl.searchParams.get('client_id')).toBe(TEST_DISCORD_CLIENT_ID)
    expect(authorizeUrl.searchParams.get('redirect_uri')).toBe(
      `${TEST_BASE_URL}/api/auth/claim/discord/callback`,
    )
    expect(authorizeUrl.searchParams.get('scope')).toBe('identify email')
    const state = authorizeUrl.searchParams.get('state')
    expect(state).toBeTruthy()

    const fetchStub = createDiscordFetchStub({
      id: '100000000000000404',
      username: 'jesse_disc',
      email: 'Jesse.Discord@Example.com',
      verified: true,
      avatar: 'abc123avatar',
    })

    const completeRes = await completeDiscordClaim(db, {
      code: 'discord-invite-code',
      state: state!,
      nonceCookie: startRes.nonceCookieValue,
      origin: TEST_BASE_URL,
      authInstance: auth,
      discordConfig: {
        clientId: TEST_DISCORD_CLIENT_ID,
        clientSecret: TEST_DISCORD_CLIENT_SECRET,
      },
      fetchImpl: fetchStub,
    })

    expect(completeRes.status).toBe('claimed')
    if (completeRes.status !== 'claimed') return
    expect(completeRes.userId).toBe('u-jesse')
    expect(completeRes.redirectTo).toBe('/')
    expect(completeRes.setCookieHeaders.some((c) => c.startsWith('better-auth.session_token='))).toBe(true)
    expect(completeRes.setCookieHeaders.some((c) => c.startsWith(`${AUTH_COOKIE_NAME}=`))).toBe(true)
    expect(
      completeRes.setCookieHeaders.some((c) => c.startsWith(`${DISCORD_CLAIM_NONCE_COOKIE_NAME}=`)),
    ).toBe(true)

    // No duplicate User created.
    const usersAfter = await db.execute(`SELECT COUNT(*) as cnt FROM user`)
    expect(usersAfter.rows[0]!.cnt).toBe(usersBefore.rows[0]!.cnt)

    // User row updated in-place with new Display Name, email, avatar, and preserved isAdmin.
    const userRow = await db.execute(
      `SELECT id, display_name, email, email_verified, image, is_admin FROM user WHERE id = 'u-jesse'`,
    )
    expect(userRow.rows[0]!.display_name).toBe('Jesse Renamed')
    expect(userRow.rows[0]!.email).toBe('jesse.discord@example.com')
    expect(userRow.rows[0]!.email_verified).toBe(1)
    expect(userRow.rows[0]!.image).toBe(
      'https://cdn.discordapp.com/avatars/100000000000000404/abc123avatar.png',
    )
    expect(userRow.rows[0]!.is_admin).toBe(1)

    // Discord account row attached to u-jesse.
    const accountRows = await db.execute(
      `SELECT provider_id, account_id, user_id FROM account WHERE user_id = 'u-jesse'`,
    )
    expect(accountRows.rows).toHaveLength(1)
    expect(accountRows.rows[0]!.provider_id).toBe('discord')
    expect(accountRows.rows[0]!.account_id).toBe('100000000000000404')

    // Picks and Players preserved.
    const pickRows = await db.execute(`SELECT id, team_id FROM pick WHERE player_id = 'lg-1:u-jesse'`)
    expect(pickRows.rows).toHaveLength(1)
    expect(pickRows.rows[0]!.team_id).toBe('BUF')

    // Invite token cleared and legacy user_session rows deleted.
    const playerRow = await db.execute(`SELECT invite_token_hash FROM player WHERE id = 'lg-1:u-jesse'`)
    expect(playerRow.rows[0]!.invite_token_hash).toBeNull()
    const legacySessions = await db.execute(
      `SELECT id FROM user_session WHERE user_id = 'u-jesse'`,
    )
    expect(legacySessions.rows).toHaveLength(0)

    // Issued Better Auth session cookie works with auth.api.getSession and loadLeagueSession.
    const sessionHeaders = new Headers({ cookie: completeRes.sessionCookieHeader })
    const baSession = await auth.api.getSession({ headers: sessionHeaders })
    expect(baSession).not.toBeNull()
    expect(baSession?.user.id).toBe('u-jesse')
    expect(baSession?.user.name).toBe('Jesse Renamed')
    expect(baSession?.user.isAdmin).toBe(true)

    const leagueSession = await loadLeagueSession(db, 'lg-1', {
      headers: sessionHeaders,
      authInstance: auth,
    })
    expect(leagueSession).toEqual({
      status: 'player',
      authMethod: 'better-auth',
      leagueId: 'lg-1',
      leagueName: 'Manning men',
      currentUser: {
        id: 'u-jesse',
        displayName: 'Jesse Renamed',
        isOwner: false,
      },
    })

    // Old Invite Link is now rejected as 'used'.
    const inviteAfter = await resolveInvite(db, invite.token, undefined)
    expect(inviteAfter.status).toBe('used')

    // Old legacy cookie is now rejected.
    const legacyAfter = await loadLeagueSession(db, 'lg-1', {
      headers: new Headers({ cookie: `${AUTH_COOKIE_NAME}=${legacyToken}` }),
      authCookie: legacyToken,
      authInstance: auth,
    })
    expect(legacyAfter).toEqual({ status: 'unauthorized' })
  })

  test('In-app Discord claim for a legacy-session User preserves Display Name/Picks/isAdmin, issues Better Auth session, and retires Invite Link + legacy sessions', async () => {
    const invite = await createInviteToken('lg-1:u-vic')
    await db.execute({
      sql: `UPDATE player SET invite_token_hash = ? WHERE id = 'lg-1:u-vic'`,
      args: [invite.secretHash],
    })
    await db.execute(`UPDATE user SET is_admin = 1 WHERE id = 'u-vic'`)
    const legacyToken = await createLegacySession(db, 'u-vic', 'vic-legacy-in-app-token')
    await seedPick(db, 'lg-1:u-vic', 'pk-vic-1', 'KC')

    const startRes = await startInAppDiscordClaim(
      db,
      {
        headers: new Headers({ cookie: `${AUTH_COOKIE_NAME}=${legacyToken}` }),
        authCookie: legacyToken,
        authInstance: auth,
      },
      {
        origin: TEST_BASE_URL,
        discordClientId: TEST_DISCORD_CLIENT_ID,
      },
    )
    expect(startRes.status).toBe('ok')
    if (startRes.status !== 'ok') return

    const state = new URL(startRes.authorizeUrl).searchParams.get('state')!
    const fetchStub = createDiscordFetchStub({
      id: '100000000000000505',
      username: 'vic_disc',
      email: 'vic.discord@example.com',
      verified: true,
    })

    const completeRes = await completeDiscordClaim(db, {
      code: 'discord-in-app-code',
      state,
      nonceCookie: startRes.nonceCookieValue,
      origin: TEST_BASE_URL,
      authInstance: auth,
      discordConfig: {
        clientId: TEST_DISCORD_CLIENT_ID,
        clientSecret: TEST_DISCORD_CLIENT_SECRET,
      },
      fetchImpl: fetchStub,
    })

    expect(completeRes.status).toBe('claimed')
    if (completeRes.status !== 'claimed') return
    expect(completeRes.userId).toBe('u-vic')

    // Display Name preserved (not overwritten by Discord username).
    const userRow = await db.execute(
      `SELECT display_name, email, is_admin FROM user WHERE id = 'u-vic'`,
    )
    expect(userRow.rows[0]!.display_name).toBe('Vic')
    expect(userRow.rows[0]!.email).toBe('vic.discord@example.com')
    expect(userRow.rows[0]!.is_admin).toBe(1)

    // Pick preserved.
    const pickRows = await db.execute(`SELECT team_id FROM pick WHERE player_id = 'lg-1:u-vic'`)
    expect(pickRows.rows[0]!.team_id).toBe('KC')

    // Better Auth session valid for both League and Admin seams.
    const sessionHeaders = new Headers({ cookie: completeRes.sessionCookieHeader })
    const adminSession = await loadAdminSession(db, {
      headers: sessionHeaders,
      authInstance: auth,
    })
    expect(adminSession).toEqual({
      status: 'admin',
      authMethod: 'better-auth',
      currentUser: { id: 'u-vic', displayName: 'Vic' },
    })

    // Invite Link retired and legacy cookie rejected.
    const playerRow = await db.execute(`SELECT invite_token_hash FROM player WHERE id = 'lg-1:u-vic'`)
    expect(playerRow.rows[0]!.invite_token_hash).toBeNull()

    const legacyAfter = await loadLeagueSession(db, 'lg-1', {
      headers: new Headers({ cookie: `${AUTH_COOKIE_NAME}=${legacyToken}` }),
      authCookie: legacyToken,
      authInstance: auth,
    })
    expect(legacyAfter).toEqual({ status: 'unauthorized' })
  })

  test('Discord claim callback rejects invalid state, mismatched nonce, expired verification, and already-linked Discord ID', async () => {
    const invite = await createInviteToken('lg-1:u-jesse')
    await db.execute({
      sql: `UPDATE player SET invite_token_hash = ? WHERE id = 'lg-1:u-jesse'`,
      args: [invite.secretHash],
    })

    const fetchStub = createDiscordFetchStub({
      id: '100000000000000606',
      username: 'jesse_disc',
      email: 'jesse@example.com',
      verified: true,
    })
    const discordConfig = {
      clientId: TEST_DISCORD_CLIENT_ID,
      clientSecret: TEST_DISCORD_CLIENT_SECRET,
    }

    // 1. Invalid state
    const badStateRes = await completeDiscordClaim(db, {
      code: 'code-1',
      state: 'nonexistent-state',
      nonceCookie: 'some-nonce',
      origin: TEST_BASE_URL,
      authInstance: auth,
      discordConfig,
      fetchImpl: fetchStub,
    })
    expect(badStateRes.status).toBe('invalid_state')

    // 2. Mismatched nonce
    const now = 1_700_000_000
    const start1 = await startInviteDiscordClaim(db, {
      rawToken: invite.token,
      displayName: 'Jesse',
      origin: TEST_BASE_URL,
      now,
      discordClientId: TEST_DISCORD_CLIENT_ID,
    })
    expect(start1.status).toBe('ok')
    if (start1.status !== 'ok') return
    const state1 = new URL(start1.authorizeUrl).searchParams.get('state')!

    const wrongNonceRes = await completeDiscordClaim(db, {
      code: 'code-2',
      state: state1,
      nonceCookie: 'wrong-nonce-value',
      origin: TEST_BASE_URL,
      now: now + 10,
      authInstance: auth,
      discordConfig,
      fetchImpl: fetchStub,
    })
    expect(wrongNonceRes.status).toBe('invalid_nonce')

    // 3. Expired verification (after 10 minutes)
    const expiredRes = await completeDiscordClaim(db, {
      code: 'code-3',
      state: state1,
      nonceCookie: start1.nonceCookieValue,
      origin: TEST_BASE_URL,
      now: now + 601,
      authInstance: auth,
      discordConfig,
      fetchImpl: fetchStub,
    })
    expect(expiredRes.status).toBe('expired')

    // 4. Already-linked Discord ID (linked to u-vic)
    await linkDiscordAccount(db, {
      userId: 'u-vic',
      discordId: '100000000000000606',
      email: 'vic@example.com',
    })
    const start2 = await startInviteDiscordClaim(db, {
      rawToken: invite.token,
      displayName: 'Jesse',
      origin: TEST_BASE_URL,
      now,
      discordClientId: TEST_DISCORD_CLIENT_ID,
    })
    expect(start2.status).toBe('ok')
    if (start2.status !== 'ok') return
    const state2 = new URL(start2.authorizeUrl).searchParams.get('state')!

    const duplicateDiscordRes = await completeDiscordClaim(db, {
      code: 'code-4',
      state: state2,
      nonceCookie: start2.nonceCookieValue,
      origin: TEST_BASE_URL,
      now: now + 10,
      authInstance: auth,
      discordConfig,
      fetchImpl: fetchStub,
    })
    expect(duplicateDiscordRes.status).toBe('discord_already_linked')

    // Confirm u-jesse remains unclaimed and invite token still intact.
    const jesseAccounts = await db.execute(`SELECT id FROM account WHERE user_id = 'u-jesse'`)
    expect(jesseAccounts.rows).toHaveLength(0)
    const jessePlayer = await db.execute(
      `SELECT invite_token_hash FROM player WHERE id = 'lg-1:u-jesse'`,
    )
    expect(jessePlayer.rows[0]!.invite_token_hash).toBe(invite.secretHash)
  })

  test('resolveCallbackOrigin derives origin from proxy headers behind TLS-terminating reverse proxies', () => {
    const proxiedReq = new Request(
      'http://127.0.0.1:3000/api/auth/claim/discord/callback?code=abc&state=xyz',
      {
        headers: {
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'nfl.example.com',
          host: '127.0.0.1:3000',
        },
      },
    )
    expect(resolveCallbackOrigin(proxiedReq)).toBe('https://nfl.example.com')

    const multiHopReq = new Request(
      'http://127.0.0.1:3000/api/auth/claim/discord/callback?code=abc&state=xyz',
      {
        headers: {
          'x-forwarded-proto': 'https, http',
          'x-forwarded-host': 'nfl.example.com, internal.proxy',
        },
      },
    )
    expect(resolveCallbackOrigin(multiHopReq)).toBe('https://nfl.example.com')

    const originHeaderReq = new Request(
      'http://127.0.0.1:3000/api/auth/claim/discord/callback?code=abc&state=xyz',
      {
        headers: {
          origin: 'https://origin.example.com',
        },
      },
    )
    expect(resolveCallbackOrigin(originHeaderReq)).toBe('https://origin.example.com')

    const directReq = new Request(
      'http://localhost:3000/api/auth/claim/discord/callback?code=abc&state=xyz',
    )
    expect(resolveCallbackOrigin(directReq)).toBe('http://localhost:3000')
  })

  test('cancelDiscordClaim consumes verification row and routes in-app cancel to /claim?error=discord_cancelled', async () => {
    const legacyToken = await createLegacySession(db, 'u-jesse', 'legacy-cancel-token-123')

    const start = await startInAppDiscordClaim(
      db,
      { authCookie: legacyToken, authInstance: auth },
      {
        origin: 'https://nfl.example.com',
        now: 1_760_000_000,
        discordClientId: TEST_DISCORD_CLIENT_ID,
      },
    )
    expect(start.status).toBe('ok')
    if (start.status !== 'ok') return

    const state = new URL(start.authorizeUrl).searchParams.get('state')!
    expect(state).toBeTruthy()

    const beforeRows = await db.execute(`SELECT id FROM verification`)
    expect(beforeRows.rows).toHaveLength(1)

    const cancelled = await cancelDiscordClaim(db, {
      state,
      legacyAuthCookie: legacyToken,
    })
    expect(cancelled).toEqual({
      kind: 'in-app',
      redirectTo: '/claim?error=discord_cancelled',
    })

    // Verification row was consumed so it does not linger.
    const afterRows = await db.execute(`SELECT id FROM verification`)
    expect(afterRows.rows).toHaveLength(0)

    // Even if state is missing, a visitor with a legacy auth cookie still routes to /claim.
    const missingStateWithLegacy = await cancelDiscordClaim(db, {
      state: null,
      legacyAuthCookie: legacyToken,
    })
    expect(missingStateWithLegacy).toEqual({
      kind: null,
      redirectTo: '/claim?error=discord_cancelled',
    })

    // Invite cancel without legacy cookie routes to /login?error=discord_cancelled.
    const invite = await createInviteToken('lg-1:u-jesse')
    await db.execute({
      sql: `UPDATE player SET invite_token_hash = ? WHERE id = 'lg-1:u-jesse'`,
      args: [invite.secretHash],
    })
    const inviteStart = await startInviteDiscordClaim(db, {
      rawToken: invite.token,
      displayName: 'Jesse',
      origin: 'https://nfl.example.com',
      now: 1_760_000_000,
      discordClientId: TEST_DISCORD_CLIENT_ID,
    })
    expect(inviteStart.status).toBe('ok')
    if (inviteStart.status !== 'ok') return
    const inviteState = new URL(inviteStart.authorizeUrl).searchParams.get('state')!

    const inviteCancelled = await cancelDiscordClaim(db, {
      state: inviteState,
      legacyAuthCookie: undefined,
    })
    expect(inviteCancelled).toEqual({
      kind: 'invite',
      redirectTo: '/login?error=discord_cancelled',
    })
    const afterInviteRows = await db.execute(`SELECT id FROM verification`)
    expect(afterInviteRows.rows).toHaveLength(0)
  })
})
