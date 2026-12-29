import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClient, type Client } from '@libsql/client'

import { createAuth, type AuthInstance } from '../src/lib/auth'
import { handleJoinLoad, handleJoinSubmit } from '../src/lib/join-handlers'
import { loadLeagueSession } from '../src/lib/league-session'
import { pushSchema, seedLaunchFixture } from './helpers/db-fixture'

const TEST_SECRET = 'test-better-auth-secret-minimum-32-chars-long'
const TEST_BASE_URL = 'http://localhost:3000'

let tmpDir: string
let client: Client
let auth: AuthInstance

describe('join route behavior', () => {
  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nfl-vibes-join-route-'))
    const url = `file:${join(tmpDir, 'join-route.db')}`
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

  test('full route flow: claiming via Invite Link issues Better Auth session, clears legacy cookie, redirects same browser, and invalidates link for other browsers', async () => {
    const { jesseInvite } = await seedLaunchFixture(client)

    const initialLoad = await handleJoinLoad(client, jesseInvite.token, { authInstance: auth })
    expect(initialLoad).toEqual({
      kind: 'render',
      state: {
        status: 'fresh',
        leagueId: 'lg-1',
        leagueName: 'Manning men',
        ownerName: 'Vic',
        playerId: 'lg-1:u-jesse',
        displayName: 'Jesse',
      },
    })

    let issuedCookieHeader = ''
    let clearedLegacyCookie = false
    const submitResult = await handleJoinSubmit(
      client,
      {
        token: jesseInvite.token,
        displayName: 'Jesse',
        email: 'jesse@example.com',
        username: 'jesse_picks',
        password: 'CorrectHorseBattery1!',
      },
      {
        authInstance: auth,
        clearLegacyCookie: () => {
          clearedLegacyCookie = true
        },
        onSessionIssued: ({ sessionCookieHeader }) => {
          issuedCookieHeader = sessionCookieHeader
        },
      },
    )

    expect(submitResult).toEqual({ status: 'entered', leagueId: 'lg-1' })
    expect(clearedLegacyCookie).toBe(true)
    expect(issuedCookieHeader).toContain('better-auth.session_token=')

    // Same browser reopening the link redirects straight to the league
    const sameBrowserReopen = await handleJoinLoad(client, jesseInvite.token, {
      headers: new Headers({ cookie: issuedCookieHeader }),
      authInstance: auth,
    })
    expect(sameBrowserReopen).toEqual({
      kind: 'redirect',
      leagueId: 'lg-1',
    })

    // Second browser opening the same link gets the used state
    const otherBrowserLoad = await handleJoinLoad(client, jesseInvite.token, { authInstance: auth })
    expect(otherBrowserLoad).toEqual({
      kind: 'render',
      state: {
        status: 'used',
        leagueName: 'Manning men',
        ownerName: 'Vic',
      },
    })

    // Issued Better Auth session authenticates loadLeagueSession
    const leagueView = await loadLeagueSession(client, undefined, {
      headers: new Headers({ cookie: issuedCookieHeader }),
      authInstance: auth,
    })
    expect(leagueView).toEqual({
      status: 'player',
      authMethod: 'better-auth',
      leagueId: 'lg-1',
      leagueName: 'Manning men',
      currentUser: {
        id: 'u-jesse',
        displayName: 'Jesse',
        isOwner: false,
      },
    })
  })
})
