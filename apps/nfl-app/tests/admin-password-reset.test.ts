import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClient, type Client } from '@libsql/client'

import {
  generateAdminPasswordResetLink,
  inspectPasswordResetToken,
  listClaimedUsersForAdmin,
  redeemPasswordResetToken,
} from '../src/lib/admin-password-reset'
import { createAuth, type AuthInstance } from '../src/lib/auth'
import { signInWithIdentifier } from '../src/lib/auth-actions'
import { claimUserCredentials } from '../src/lib/claim-user'
import { pushSchema, seedLaunchFixture } from './helpers/db-fixture'

const TEST_SECRET = 'test-better-auth-secret-minimum-32-chars-long'
const TEST_BASE_URL = 'http://localhost:3000'

let tmpDir: string
let db: Client
let auth: AuthInstance

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'nfl-vibes-admin-pw-reset-'))
  const url = `file:${join(tmpDir, 'admin-pw-reset.db')}`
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

async function setupAdminAndClaimedPlayer() {
  await db.execute(`UPDATE user SET is_admin = 1 WHERE id = 'u-vic'`)
  const adminClaim = await claimUserCredentials(db, auth, {
    userId: 'u-vic',
    email: 'vic@example.com',
    username: 'vic_admin',
    password: 'AdminPassword123!',
  })
  if (adminClaim.status !== 'claimed') throw new Error('expected admin claim')

  const playerClaim = await claimUserCredentials(db, auth, {
    userId: 'u-jesse',
    email: 'jesse@example.com',
    username: 'jesse_picks',
    password: 'OldPassword123!',
  })
  if (playerClaim.status !== 'claimed') throw new Error('expected player claim')

  return {
    adminAuth: {
      headers: new Headers({ cookie: adminClaim.sessionCookieHeader }),
      authInstance: auth,
    },
    playerAuth: {
      headers: new Headers({ cookie: playerClaim.sessionCookieHeader }),
      authInstance: auth,
    },
  }
}

describe('listClaimedUsersForAdmin', () => {
  test('returns claimed users for an Admin and rejects non-Admin or unauthenticated callers', async () => {
    const { adminAuth, playerAuth } = await setupAdminAndClaimedPlayer()
    await db.execute(`INSERT INTO user (id, display_name, is_admin) VALUES ('u-unclaimed', 'Pat', 0)`)

    const unauth = await listClaimedUsersForAdmin(db, { authInstance: auth })
    expect(unauth).toEqual({ status: 'unauthorized' })

    const nonAdmin = await listClaimedUsersForAdmin(db, playerAuth)
    expect(nonAdmin).toEqual({ status: 'unauthorized' })

    const adminResult = await listClaimedUsersForAdmin(db, adminAuth)
    expect(adminResult).toEqual({
      status: 'ok',
      users: [
        {
          id: 'u-jesse',
          displayName: 'Jesse',
          email: 'jesse@example.com',
          username: 'jesse_picks',
        },
        {
          id: 'u-vic',
          displayName: 'Vic',
          email: 'vic@example.com',
          username: 'vic_admin',
        },
      ],
    })
  })
})

describe('generateAdminPasswordResetLink', () => {
  test('Admin mints a 1-hour expiring reset link for a claimed User; rejects non-Admin, unauthenticated, unknown, and unclaimed Users', async () => {
    const { adminAuth, playerAuth } = await setupAdminAndClaimedPlayer()
    await db.execute(`INSERT INTO user (id, display_name, is_admin) VALUES ('u-unclaimed', 'Pat', 0)`)

    const now = 1_760_000_000

    expect(
      await generateAdminPasswordResetLink(
        db,
        { authInstance: auth },
        { targetUserId: 'u-jesse', origin: 'https://nflvibes.app', now },
      ),
    ).toEqual({ status: 'unauthorized' })

    expect(
      await generateAdminPasswordResetLink(db, playerAuth, {
        targetUserId: 'u-jesse',
        origin: 'https://nflvibes.app',
        now,
      }),
    ).toEqual({ status: 'unauthorized' })

    expect(
      await generateAdminPasswordResetLink(db, adminAuth, {
        targetUserId: 'u-missing',
        origin: 'https://nflvibes.app',
        now,
      }),
    ).toEqual({ status: 'not_found' })

    expect(
      await generateAdminPasswordResetLink(db, adminAuth, {
        targetUserId: 'u-unclaimed',
        origin: 'https://nflvibes.app',
        now,
      }),
    ).toEqual({ status: 'unclaimed' })

    const minted = await generateAdminPasswordResetLink(db, adminAuth, {
      targetUserId: 'u-jesse',
      origin: 'https://nflvibes.app/',
      now,
    })

    expect(minted.status).toBe('ok')
    if (minted.status !== 'ok') return

    expect(minted.expiresAt).toBe(now + 3600)
    expect(minted.resetPath).toMatch(/^\/reset-password\/[A-Za-z0-9_-]{43}$/)
    expect(minted.resetUrl).toBe(`https://nflvibes.app${minted.resetPath}`)
    expect(minted.targetUser).toEqual({
      id: 'u-jesse',
      displayName: 'Jesse',
      email: 'jesse@example.com',
      username: 'jesse_picks',
    })
  })

  test('excludes and rejects claimed Users who have neither email nor username, while allowing Discord-only Users with an email', async () => {
    const { adminAuth } = await setupAdminAndClaimedPlayer()
    const now = 1_760_000_000

    // Claimed via Discord with no email and no username
    await db.execute({
      sql: `INSERT INTO user (id, display_name, is_admin, email, username)
            VALUES ('u-discord-no-id', 'Ghost', 0, NULL, NULL)`,
      args: [],
    })
    await db.execute({
      sql: `INSERT INTO account (id, account_id, provider_id, user_id)
            VALUES ('acc-discord-no-id', 'discord-no-id', 'discord', 'u-discord-no-id')`,
      args: [],
    })

    // Claimed via Discord with an email only (no username)
    await db.execute({
      sql: `INSERT INTO user (id, display_name, is_admin, email, username)
            VALUES ('u-discord-email', 'Dana', 0, 'dana@example.com', NULL)`,
      args: [],
    })
    await db.execute({
      sql: `INSERT INTO account (id, account_id, provider_id, user_id)
            VALUES ('acc-discord-email', 'discord-email', 'discord', 'u-discord-email')`,
      args: [],
    })

    const listed = await listClaimedUsersForAdmin(db, adminAuth)
    expect(listed.status).toBe('ok')
    if (listed.status !== 'ok') return
    const listedIds = listed.users.map((u) => u.id)
    expect(listedIds).not.toContain('u-discord-no-id')
    expect(listedIds).toContain('u-discord-email')

    const rejected = await generateAdminPasswordResetLink(db, adminAuth, {
      targetUserId: 'u-discord-no-id',
      origin: 'https://nflvibes.app',
      now,
    })
    expect(rejected.status).toBe('no_identifier')

    const allowed = await generateAdminPasswordResetLink(db, adminAuth, {
      targetUserId: 'u-discord-email',
      origin: 'https://nflvibes.app',
      now,
    })
    expect(allowed.status).toBe('ok')
  })
})

describe('inspectPasswordResetToken', () => {
  test('returns valid for a live token, invalid for unknown/blank tokens, and expired once past expiresAt', async () => {
    const { adminAuth } = await setupAdminAndClaimedPlayer()
    const now = 1_760_000_000

    const minted = await generateAdminPasswordResetLink(db, adminAuth, {
      targetUserId: 'u-jesse',
      origin: 'https://nflvibes.app',
      now,
    })
    if (minted.status !== 'ok') throw new Error('expected minted link')
    const rawToken = minted.resetPath.replace('/reset-password/', '')

    expect(await inspectPasswordResetToken(db, rawToken, { now: now + 100 })).toEqual({
      status: 'valid',
      user: {
        id: 'u-jesse',
        displayName: 'Jesse',
        email: 'jesse@example.com',
        username: 'jesse_picks',
      },
      expiresAt: now + 3600,
    })

    expect(await inspectPasswordResetToken(db, '', { now })).toEqual({ status: 'invalid' })
    expect(await inspectPasswordResetToken(db, 'not-a-real-token', { now })).toEqual({
      status: 'invalid',
    })

    expect(await inspectPasswordResetToken(db, rawToken, { now: now + 3600 })).toEqual({
      status: 'expired',
    })
    expect(await inspectPasswordResetToken(db, rawToken, { now: now + 3601 })).toEqual({
      status: 'expired',
    })
  })
})

describe('redeemPasswordResetToken', () => {
  test('redeems a valid token, updates password for immediate Better Auth sign-in, invalidates old password, and rejects replay', async () => {
    const { adminAuth } = await setupAdminAndClaimedPlayer()
    const now = 1_760_000_000

    const minted = await generateAdminPasswordResetLink(db, adminAuth, {
      targetUserId: 'u-jesse',
      origin: 'https://nflvibes.app',
      now,
    })
    if (minted.status !== 'ok') throw new Error('expected minted link')
    const rawToken = minted.resetPath.replace('/reset-password/', '')

    const redeemed = await redeemPasswordResetToken(db, {
      rawToken,
      newPassword: 'BrandNewPassword456!',
      now: now + 120,
      authInstance: auth,
    })

    expect(redeemed).toEqual({
      status: 'ok',
      userId: 'u-jesse',
      email: 'jesse@example.com',
      username: 'jesse_picks',
    })

    // Token is strictly single-use: inspecting or replaying fails
    expect(await inspectPasswordResetToken(db, rawToken, { now: now + 121 })).toEqual({
      status: 'invalid',
    })
    expect(
      await redeemPasswordResetToken(db, {
        rawToken,
        newPassword: 'AnotherPassword789!',
        now: now + 122,
        authInstance: auth,
      }),
    ).toEqual({ status: 'invalid' })

    // Old password no longer works
    const oldSignIn = await signInWithIdentifier(
      auth,
      { identifier: 'jesse@example.com', password: 'OldPassword123!' },
    )
    expect(oldSignIn.status).toBe('invalid_credentials')

    // New password works immediately via Better Auth
    const newSignIn = await signInWithIdentifier(auth, {
      identifier: 'jesse@example.com',
      password: 'BrandNewPassword456!',
    })
    expect(newSignIn.status).toBe('authenticated')
  })

  test('rejects an expired token without changing the password', async () => {
    const { adminAuth } = await setupAdminAndClaimedPlayer()
    const now = 1_760_000_000

    const minted = await generateAdminPasswordResetLink(db, adminAuth, {
      targetUserId: 'u-jesse',
      origin: 'https://nflvibes.app',
      now,
    })
    if (minted.status !== 'ok') throw new Error('expected minted link')
    const rawToken = minted.resetPath.replace('/reset-password/', '')

    const expiredResult = await redeemPasswordResetToken(db, {
      rawToken,
      newPassword: 'ShouldNotApply456!',
      now: now + 3600,
      authInstance: auth,
    })
    expect(expiredResult).toEqual({ status: 'expired' })

    // Expired row was cleaned up
    expect(await inspectPasswordResetToken(db, rawToken, { now: now + 100 })).toEqual({
      status: 'invalid',
    })

    // Old password still works
    const oldSignIn = await signInWithIdentifier(auth, {
      identifier: 'jesse@example.com',
      password: 'OldPassword123!',
    })
    expect(oldSignIn.status).toBe('authenticated')
  })

  test('rejects weak or overlong passwords without consuming the token', async () => {
    const { adminAuth } = await setupAdminAndClaimedPlayer()
    const now = 1_760_000_000

    const minted = await generateAdminPasswordResetLink(db, adminAuth, {
      targetUserId: 'u-jesse',
      origin: 'https://nflvibes.app',
      now,
    })
    if (minted.status !== 'ok') throw new Error('expected minted link')
    const rawToken = minted.resetPath.replace('/reset-password/', '')

    const tooShort = await redeemPasswordResetToken(db, {
      rawToken,
      newPassword: 'short7!',
      now: now + 10,
      authInstance: auth,
    })
    expect(tooShort.status).toBe('invalid_password')

    const tooLong = await redeemPasswordResetToken(db, {
      rawToken,
      newPassword: 'a'.repeat(129),
      now: now + 10,
      authInstance: auth,
    })
    expect(tooLong.status).toBe('invalid_password')

    // Token was NOT consumed and can still be inspected and redeemed
    expect(await inspectPasswordResetToken(db, rawToken, { now: now + 20 })).toMatchObject({
      status: 'valid',
    })

    const redeemed = await redeemPasswordResetToken(db, {
      rawToken,
      newPassword: 'ValidAfterRetry99!',
      now: now + 30,
      authInstance: auth,
    })
    expect(redeemed.status).toBe('ok')
  })

  test('inserts a credential account row when redeeming for a claimed User without one (e.g. Discord-only)', async () => {
    const { adminAuth } = await setupAdminAndClaimedPlayer()
    const now = 1_760_000_000

    await db.execute({
      sql: `INSERT INTO user (id, display_name, is_admin, email, username, display_username)
            VALUES ('u-discord', 'Sam', 0, 'sam@example.com', 'sam_discord', 'Sam_Discord')`,
      args: [],
    })
    await db.execute({
      sql: `INSERT INTO account (id, account_id, provider_id, user_id)
            VALUES ('acc-discord-1', 'discord-12345', 'discord', 'u-discord')`,
      args: [],
    })

    const minted = await generateAdminPasswordResetLink(db, adminAuth, {
      targetUserId: 'u-discord',
      origin: 'https://nflvibes.app',
      now,
    })
    if (minted.status !== 'ok') throw new Error('expected minted link')
    const rawToken = minted.resetPath.replace('/reset-password/', '')

    const redeemed = await redeemPasswordResetToken(db, {
      rawToken,
      newPassword: 'DiscordNowHasPassword1!',
      now: now + 60,
      authInstance: auth,
    })
    expect(redeemed).toEqual({
      status: 'ok',
      userId: 'u-discord',
      email: 'sam@example.com',
      username: 'sam_discord',
    })

    const signIn = await signInWithIdentifier(auth, {
      identifier: 'sam@example.com',
      password: 'DiscordNowHasPassword1!',
    })
    expect(signIn.status).toBe('authenticated')
  })
})
