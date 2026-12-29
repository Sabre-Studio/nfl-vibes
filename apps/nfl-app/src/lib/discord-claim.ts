import type { Client, Transaction } from '@libsql/client'

import type { AuthInstance, DiscordAuthConfig } from './auth'
import { LEGACY_AUTH_COOKIE_NAME, resolveAuthSession, type SessionAuthArg } from './auth-session'
import { MAX_DISPLAY_NAME_LENGTH } from './claim-user'
import {
  constantTimeEqualHex,
  generateRandomSecret,
  parseInviteToken,
  sha256Hex,
} from './invite-token'
import { errorMatches, MAX_BUSY_RETRIES } from './pick-write-utils'
import clearUserInviteTokens from './queries/clear-user-invite-tokens.sql'
import deleteUserLegacySessions from './queries/delete-user-legacy-sessions.sql'
import deleteVerificationById from './queries/delete-verification-by-id.sql'
import findAccountByProvider from './queries/find-account-by-provider.sql'
import findUserByEmail from './queries/find-user-by-email.sql'
import getLeaguePlayerByUser from './queries/get-league-player-by-user.sql'
import getPlayerInvite from './queries/get-player-invite.sql'
import getUserClaimState from './queries/get-user-claim-state.sql'
import getVerificationByIdentifier from './queries/get-verification-by-identifier.sql'
import insertOAuthAccount from './queries/insert-oauth-account.sql'
import insertVerification from './queries/insert-verification.sql'
import updateUserClaimDiscord from './queries/update-user-claim-discord.sql'

export const DISCORD_CLAIM_NONCE_COOKIE_NAME = 'nfl_vibes_discord_claim_nonce'
export const DISCORD_CLAIM_TTL_SECONDS = 600
export const DISCORD_CLAIM_CALLBACK_PATH = '/api/auth/claim/discord/callback'

const DISCORD_CLAIM_IDENTIFIER_PREFIX = 'discord-claim:'
const DISCORD_AUTHORIZE_URL = 'https://discord.com/api/oauth2/authorize'
const DISCORD_TOKEN_URL = 'https://discord.com/api/oauth2/token'
const DISCORD_ME_URL = 'https://discord.com/api/users/@me'
const DISCORD_SCOPES = 'identify email'

export type DiscordClaimKind = 'invite' | 'in-app'

type StoredDiscordClaimPayload =
  | {
      kind: 'invite'
      userId: string
      playerId: string
      inviteSecretHash: string
      displayName: string
      nonceHash: string
    }
  | {
      kind: 'in-app'
      userId: string
      nonceHash: string
    }

type DiscordTokenResponse = {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  scope?: string
  token_type?: string
}

type DiscordUserProfile = {
  id?: string
  username?: string
  discriminator?: string | null
  global_name?: string | null
  email?: string | null
  verified?: boolean
  avatar?: string | null
}

export type StartInviteDiscordClaimInput = {
  rawToken: string
  displayName: string
  origin: string
  authInput?: SessionAuthArg
  now?: number
  discordClientId?: string
}

export type StartInviteDiscordClaimResult =
  | {
      status: 'ok'
      authorizeUrl: string
      nonceCookieValue: string
      expiresAt: number
    }
  | { status: 'not_configured'; message: string }
  | { status: 'invalid_display_name'; message: string }
  | { status: 'already_entered_same_browser'; leagueId: string }
  | { status: 'already_player'; leagueId: string; leagueName: string }
  | { status: 'used'; leagueName: string; ownerName: string }
  | { status: 'not_found' }

export type StartInAppDiscordClaimInput = {
  origin: string
  now?: number
  discordClientId?: string
}

export type StartInAppDiscordClaimResult =
  | {
      status: 'ok'
      authorizeUrl: string
      nonceCookieValue: string
      expiresAt: number
    }
  | { status: 'not_configured'; message: string }
  | { status: 'unauthenticated'; message: string }
  | { status: 'already_claimed'; message: string }

export type CompleteDiscordClaimInput = {
  code: string | null | undefined
  state: string | null | undefined
  nonceCookie: string | null | undefined
  origin: string
  now?: number
  authInstance?: AuthInstance
  discordConfig?: DiscordAuthConfig
  fetchImpl?: typeof fetch
}

export type CompleteDiscordClaimResult =
  | {
      status: 'claimed'
      kind: DiscordClaimKind
      userId: string
      displayName: string
      sessionCookieHeader: string
      setCookieHeaders: string[]
      redirectTo: string
    }
  | { status: 'not_configured'; kind?: DiscordClaimKind; message: string }
  | { status: 'invalid_state'; kind?: DiscordClaimKind; message: string }
  | { status: 'invalid_nonce'; kind?: DiscordClaimKind; message: string }
  | { status: 'expired'; kind?: DiscordClaimKind; message: string }
  | { status: 'oauth_exchange_failed'; kind: DiscordClaimKind; message: string }
  | { status: 'already_claimed'; kind: DiscordClaimKind; message: string }
  | { status: 'invite_used'; kind: 'invite'; message: string }
  | { status: 'discord_already_linked'; kind: DiscordClaimKind; message: string }
  | { status: 'email_taken'; kind: DiscordClaimKind; message: string }

function normalizeOrigin(origin: string): string {
  return origin.replace(/\/+$/, '')
}

export function resolveCallbackOrigin(request: Request): string {
  const url = new URL(request.url)
  const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim()
  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim()
  if (forwardedHost) {
    const protocol = forwardedProto || url.protocol.replace(/:$/, '') || 'http'
    return `${protocol}://${forwardedHost}`
  }

  const originHeader = request.headers.get('origin')?.trim()
  if (originHeader && originHeader !== 'null') {
    return originHeader
  }

  const host = request.headers.get('host')?.trim()
  if (host) {
    const protocol = forwardedProto || url.protocol.replace(/:$/, '') || 'http'
    return `${protocol}://${host}`
  }

  return url.origin
}

function buildCallbackUrl(origin: string): string {
  return `${normalizeOrigin(origin)}${DISCORD_CLAIM_CALLBACK_PATH}`
}

function buildDiscordAuthorizeUrl(input: {
  clientId: string
  redirectUri: string
  state: string
}): string {
  const url = new URL(DISCORD_AUTHORIZE_URL)
  url.searchParams.set('client_id', input.clientId)
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', DISCORD_SCOPES)
  url.searchParams.set('state', input.state)
  return url.toString()
}

async function buildClaimIdentifier(state: string): Promise<string> {
  return `${DISCORD_CLAIM_IDENTIFIER_PREFIX}${await sha256Hex(state)}`
}

function buildDiscordAvatarUrl(profile: DiscordUserProfile): string | null {
  if (!profile.id) return null
  if (profile.avatar) {
    const format = profile.avatar.startsWith('a_') ? 'gif' : 'png'
    return `https://cdn.discordapp.com/avatars/${profile.id}/${profile.avatar}.${format}`
  }
  if (/^\d+$/.test(profile.id)) {
    const index =
      !profile.discriminator || profile.discriminator === '0'
        ? Number(BigInt(profile.id) >> BigInt(22)) % 6
        : Number.parseInt(profile.discriminator, 10) % 5
    return `https://cdn.discordapp.com/embed/avatars/${index}.png`
  }
  return null
}

function parseStoredPayload(raw: string): StoredDiscordClaimPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredDiscordClaimPayload>
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.kind === 'invite') {
      if (
        typeof parsed.userId === 'string' &&
        typeof parsed.playerId === 'string' &&
        typeof parsed.inviteSecretHash === 'string' &&
        typeof parsed.displayName === 'string' &&
        typeof parsed.nonceHash === 'string'
      ) {
        return {
          kind: 'invite',
          userId: parsed.userId,
          playerId: parsed.playerId,
          inviteSecretHash: parsed.inviteSecretHash,
          displayName: parsed.displayName,
          nonceHash: parsed.nonceHash,
        }
      }
      return null
    }
    if (parsed.kind === 'in-app') {
      if (typeof parsed.userId === 'string' && typeof parsed.nonceHash === 'string') {
        return {
          kind: 'in-app',
          userId: parsed.userId,
          nonceHash: parsed.nonceHash,
        }
      }
      return null
    }
    return null
  } catch {
    return null
  }
}

async function signBetterAuthCookieValue(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value))
  let binary = ''
  for (const byte of new Uint8Array(signature)) {
    binary += String.fromCharCode(byte)
  }
  const base64Signature = btoa(binary)
  return encodeURIComponent(`${value}.${base64Signature}`)
}

function serializeSetCookieHeader(
  name: string,
  encodedValue: string,
  options: {
    maxAge?: number
    domain?: string
    path?: string
    httpOnly?: boolean
    secure?: boolean
    sameSite?: string | boolean
    partitioned?: boolean
  },
): string {
  let cookie = `${name}=${encodedValue}`
  if (typeof options.maxAge === 'number') {
    cookie += `; Max-Age=${Math.floor(options.maxAge)}`
  }
  if (options.domain) {
    cookie += `; Domain=${options.domain}`
  }
  if (options.path) {
    cookie += `; Path=${options.path}`
  }
  if (options.httpOnly) {
    cookie += '; HttpOnly'
  }
  if (options.secure) {
    cookie += '; Secure'
  }
  if (typeof options.sameSite === 'string' && options.sameSite.length > 0) {
    cookie += `; SameSite=${options.sameSite.charAt(0).toUpperCase() + options.sameSite.slice(1)}`
  }
  if (options.partitioned) {
    cookie += '; Partitioned'
  }
  return cookie
}

export function buildDiscordClaimNonceCookieOptions(secure: boolean) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    path: '/',
    secure,
    maxAge: DISCORD_CLAIM_TTL_SECONDS,
  }
}

export function buildClearCookieHeader(name: string, secure: boolean): string {
  return serializeSetCookieHeader(name, '', {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure,
    maxAge: 0,
  })
}

export async function startInviteDiscordClaim(
  db: Client,
  input: StartInviteDiscordClaimInput,
): Promise<StartInviteDiscordClaimResult> {
  const clientId = input.discordClientId ?? process.env.DISCORD_CLIENT_ID
  if (!clientId) {
    return {
      status: 'not_configured',
      message: 'Discord sign-in is not configured on this server.',
    }
  }

  const trimmedDisplayName = input.displayName.trim()
  if (trimmedDisplayName.length === 0) {
    return { status: 'invalid_display_name', message: 'Enter a display name.' }
  }
  if (trimmedDisplayName.length > MAX_DISPLAY_NAME_LENGTH) {
    return {
      status: 'invalid_display_name',
      message: `Display name must be ${MAX_DISPLAY_NAME_LENGTH} characters or fewer.`,
    }
  }

  const parsed = parseInviteToken(input.rawToken)
  if (!parsed) return { status: 'not_found' }

  const player = await getPlayerInvite.run(db, { player_id: parsed.playerId })
  if (!player) return { status: 'not_found' }

  if (input.authInput) {
    const resolvedAuth = await resolveAuthSession(db, input.authInput)
    if (resolvedAuth.status === 'authenticated') {
      if (resolvedAuth.authMethod === 'better-auth' && resolvedAuth.user.id === player.user_id) {
        return { status: 'already_entered_same_browser', leagueId: player.league_id }
      }
      if (resolvedAuth.user.id !== player.user_id) {
        const existingPlayer = await getLeaguePlayerByUser.run(db, {
          league_id: player.league_id,
          user_id: resolvedAuth.user.id,
        })
        if (existingPlayer) {
          return {
            status: 'already_player',
            leagueId: player.league_id,
            leagueName: player.league_name,
          }
        }
      }
    }
  }

  const expectedInviteHash = await sha256Hex(parsed.secret)
  if (
    player.is_claimed ||
    player.invite_token_hash === null ||
    !constantTimeEqualHex(player.invite_token_hash, expectedInviteHash)
  ) {
    return {
      status: 'used',
      leagueName: player.league_name,
      ownerName: player.owner_name,
    }
  }

  const state = generateRandomSecret(32)
  const nonce = generateRandomSecret(32)
  const identifier = await buildClaimIdentifier(state)
  const nonceHash = await sha256Hex(nonce)
  const nowSeconds = input.now ?? Math.floor(Date.now() / 1000)
  const expiresAt = nowSeconds + DISCORD_CLAIM_TTL_SECONDS

  const payload: StoredDiscordClaimPayload = {
    kind: 'invite',
    userId: player.user_id,
    playerId: player.player_id,
    inviteSecretHash: expectedInviteHash,
    displayName: trimmedDisplayName,
    nonceHash,
  }

  await insertVerification.run(db, {
    id: crypto.randomUUID(),
    identifier,
    value: JSON.stringify(payload),
    expires_at: expiresAt,
    created_at: nowSeconds,
    updated_at: nowSeconds,
  })

  return {
    status: 'ok',
    authorizeUrl: buildDiscordAuthorizeUrl({
      clientId,
      redirectUri: buildCallbackUrl(input.origin),
      state,
    }),
    nonceCookieValue: nonce,
    expiresAt,
  }
}

export async function startInAppDiscordClaim(
  db: Client,
  authInput: SessionAuthArg,
  input: StartInAppDiscordClaimInput,
): Promise<StartInAppDiscordClaimResult> {
  const clientId = input.discordClientId ?? process.env.DISCORD_CLIENT_ID
  if (!clientId) {
    return {
      status: 'not_configured',
      message: 'Discord sign-in is not configured on this server.',
    }
  }

  const resolved = await resolveAuthSession(db, authInput)
  if (resolved.status === 'unauthenticated') {
    return {
      status: 'unauthenticated',
      message: 'You must be signed in to claim your identity.',
    }
  }
  if (resolved.authMethod !== 'legacy') {
    return {
      status: 'already_claimed',
      message: 'This User has already been claimed.',
    }
  }

  const state = generateRandomSecret(32)
  const nonce = generateRandomSecret(32)
  const identifier = await buildClaimIdentifier(state)
  const nonceHash = await sha256Hex(nonce)
  const nowSeconds = input.now ?? Math.floor(Date.now() / 1000)
  const expiresAt = nowSeconds + DISCORD_CLAIM_TTL_SECONDS

  const payload: StoredDiscordClaimPayload = {
    kind: 'in-app',
    userId: resolved.user.id,
    nonceHash,
  }

  await insertVerification.run(db, {
    id: crypto.randomUUID(),
    identifier,
    value: JSON.stringify(payload),
    expires_at: expiresAt,
    created_at: nowSeconds,
    updated_at: nowSeconds,
  })

  return {
    status: 'ok',
    authorizeUrl: buildDiscordAuthorizeUrl({
      clientId,
      redirectUri: buildCallbackUrl(input.origin),
      state,
    }),
    nonceCookieValue: nonce,
    expiresAt,
  }
}

type ConsumeVerificationResult =
  | { ok: true; payload: StoredDiscordClaimPayload }
  | { ok: false; status: 'invalid_state' | 'invalid_nonce' | 'expired'; kind?: DiscordClaimKind }

async function consumeClaimVerification(
  db: Client,
  input: {
    identifier: string
    nonceHash: string
    nowSeconds: number
  },
): Promise<ConsumeVerificationResult> {
  for (let attempt = 0; attempt <= MAX_BUSY_RETRIES; attempt++) {
    let tx: Transaction | null = null
    try {
      tx = await db.transaction('write')

      const verification = await getVerificationByIdentifier.run(tx, {
        identifier: input.identifier,
      })
      if (!verification) {
        await tx.rollback()
        return { ok: false, status: 'invalid_state' }
      }

      const payload = parseStoredPayload(verification.value)
      if (!payload) {
        await deleteVerificationById.run(tx, { id: verification.id })
        await tx.commit()
        return { ok: false, status: 'invalid_state' }
      }

      if (verification.expires_at <= input.nowSeconds) {
        await deleteVerificationById.run(tx, { id: verification.id })
        await tx.commit()
        return { ok: false, status: 'expired', kind: payload.kind }
      }

      if (!constantTimeEqualHex(payload.nonceHash, input.nonceHash)) {
        await tx.rollback()
        return { ok: false, status: 'invalid_nonce', kind: payload.kind }
      }

      const deleted = await deleteVerificationById.run(tx, { id: verification.id })
      if (!deleted) {
        await tx.rollback()
        return { ok: false, status: 'invalid_state', kind: payload.kind }
      }

      await tx.commit()
      return { ok: true, payload }
    } catch (error) {
      if (tx && !tx.closed) {
        await tx.rollback().catch(() => {})
      }
      if (
        errorMatches(
          error,
          /SQLITE_BUSY|database is locked|cannot start a transaction within a transaction/i,
        ) &&
        attempt < MAX_BUSY_RETRIES
      ) {
        await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)))
        continue
      }
      throw error
    }
  }
  return { ok: false, status: 'invalid_state' }
}

export async function cancelDiscordClaim(
  db: Client,
  input: {
    state: string | null | undefined
    legacyAuthCookie?: string | null | undefined
  },
): Promise<{
  kind: DiscordClaimKind | null
  redirectTo: string
}> {
  let kind: DiscordClaimKind | null = null

  if (input.state) {
    const identifier = await buildClaimIdentifier(input.state)
    for (let attempt = 0; attempt <= MAX_BUSY_RETRIES; attempt++) {
      let tx: Transaction | null = null
      try {
        tx = await db.transaction('write')
        const verification = await getVerificationByIdentifier.run(tx, { identifier })
        if (!verification) {
          await tx.rollback()
          break
        }
        const payload = parseStoredPayload(verification.value)
        if (payload) {
          kind = payload.kind
        }
        await deleteVerificationById.run(tx, { id: verification.id })
        await tx.commit()
        break
      } catch (error) {
        if (tx && !tx.closed) {
          await tx.rollback().catch(() => {})
        }
        if (
          errorMatches(
            error,
            /SQLITE_BUSY|database is locked|cannot start a transaction within a transaction/i,
          ) &&
          attempt < MAX_BUSY_RETRIES
        ) {
          await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)))
          continue
        }
        throw error
      }
    }
  }

  const redirectPath = kind === 'in-app' || Boolean(input.legacyAuthCookie) ? '/claim' : '/login'
  return {
    kind,
    redirectTo: `${redirectPath}?error=discord_cancelled`,
  }
}

export async function completeDiscordClaim(
  db: Client,
  input: CompleteDiscordClaimInput,
): Promise<CompleteDiscordClaimResult> {
  const clientId = input.discordConfig?.clientId ?? process.env.DISCORD_CLIENT_ID
  const clientSecret = input.discordConfig?.clientSecret ?? process.env.DISCORD_CLIENT_SECRET
  if (!clientId || !clientSecret) {
    return {
      status: 'not_configured',
      message: 'Discord sign-in is not configured on this server.',
    }
  }

  if (!input.code || !input.state) {
    return {
      status: 'invalid_state',
      message: 'Missing Discord authorization code or state.',
    }
  }
  if (!input.nonceCookie) {
    return {
      status: 'invalid_nonce',
      message: 'Discord sign-in session expired or did not match this browser.',
    }
  }

  const nowSeconds = input.now ?? Math.floor(Date.now() / 1000)
  const identifier = await buildClaimIdentifier(input.state)
  const nonceHash = await sha256Hex(input.nonceCookie)

  const consumed = await consumeClaimVerification(db, {
    identifier,
    nonceHash,
    nowSeconds,
  })
  if (!consumed.ok) {
    switch (consumed.status) {
      case 'expired':
        return {
          status: 'expired',
          kind: consumed.kind,
          message: 'Your Discord sign-in link expired. Please try again.',
        }
      case 'invalid_nonce':
        return {
          status: 'invalid_nonce',
          kind: consumed.kind,
          message: 'Discord sign-in must be completed in the same browser that started it.',
        }
      case 'invalid_state':
        return {
          status: 'invalid_state',
          kind: consumed.kind,
          message: 'Invalid or already-used Discord sign-in state.',
        }
    }
  }

  const { payload } = consumed
  const fetchFn = input.fetchImpl ?? globalThis.fetch
  const redirectUri = buildCallbackUrl(input.origin)

  let tokenData: DiscordTokenResponse
  try {
    const tokenRes = await fetchFn(DISCORD_TOKEN_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'authorization_code',
        code: input.code,
        redirect_uri: redirectUri,
      }).toString(),
    })

    if (!tokenRes.ok) {
      return {
        status: 'oauth_exchange_failed',
        kind: payload.kind,
        message: 'Discord authorization failed. Please try again.',
      }
    }
    tokenData = (await tokenRes.json()) as DiscordTokenResponse
    if (!tokenData.access_token) {
      return {
        status: 'oauth_exchange_failed',
        kind: payload.kind,
        message: 'Discord did not return an access token.',
      }
    }
  } catch {
    return {
      status: 'oauth_exchange_failed',
      kind: payload.kind,
      message: 'Unable to reach Discord to finish sign-in.',
    }
  }

  let profile: DiscordUserProfile
  try {
    const profileRes = await fetchFn(DISCORD_ME_URL, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${tokenData.access_token}`,
        accept: 'application/json',
      },
    })
    if (!profileRes.ok) {
      return {
        status: 'oauth_exchange_failed',
        kind: payload.kind,
        message: 'Unable to load your Discord profile.',
      }
    }
    profile = (await profileRes.json()) as DiscordUserProfile
    if (!profile.id) {
      return {
        status: 'oauth_exchange_failed',
        kind: payload.kind,
        message: 'Discord profile is missing a user ID.',
      }
    }
  } catch {
    return {
      status: 'oauth_exchange_failed',
      kind: payload.kind,
      message: 'Unable to reach Discord to load your profile.',
    }
  }

  const normalizedEmail = profile.email ? profile.email.trim().toLowerCase() : null
  const emailVerifiedInt = normalizedEmail && profile.verified ? 1 : 0
  const avatarUrl = buildDiscordAvatarUrl(profile)
  const accessTokenExpiresAt =
    typeof tokenData.expires_in === 'number' ? nowSeconds + Math.floor(tokenData.expires_in) : null

  let finalDisplayName = ''

  for (let attempt = 0; attempt <= MAX_BUSY_RETRIES; attempt++) {
    let tx: Transaction | null = null
    try {
      tx = await db.transaction('write')

      const userState = await getUserClaimState.run(tx, { user_id: payload.userId })
      if (!userState) {
        await tx.rollback()
        return {
          status: 'already_claimed',
          kind: payload.kind,
          message: 'This User could not be found.',
        }
      }
      if (userState.is_claimed) {
        await tx.rollback()
        return {
          status: 'already_claimed',
          kind: payload.kind,
          message: 'This User has already been claimed. Sign in instead.',
        }
      }

      if (payload.kind === 'invite') {
        const freshPlayer = await getPlayerInvite.run(tx, { player_id: payload.playerId })
        if (
          !freshPlayer ||
          freshPlayer.is_claimed ||
          freshPlayer.invite_token_hash === null ||
          !constantTimeEqualHex(freshPlayer.invite_token_hash, payload.inviteSecretHash)
        ) {
          await tx.rollback()
          return {
            status: 'invite_used',
            kind: 'invite',
            message: 'This Invite Link is no longer active.',
          }
        }
      }

      const existingDiscordAccount = await findAccountByProvider.run(tx, {
        provider_id: 'discord',
        account_id: profile.id,
      })
      if (existingDiscordAccount) {
        await tx.rollback()
        return {
          status: 'discord_already_linked',
          kind: payload.kind,
          message: 'That Discord account is already linked to another Player.',
        }
      }

      if (normalizedEmail) {
        const emailOwner = await findUserByEmail.run(tx, {
          email: normalizedEmail,
          exclude_user_id: payload.userId,
        })
        if (emailOwner) {
          await tx.rollback()
          return {
            status: 'email_taken',
            kind: payload.kind,
            message: 'The email address on your Discord account is already in use.',
          }
        }
      }

      finalDisplayName = payload.kind === 'invite' ? payload.displayName : userState.display_name

      await updateUserClaimDiscord.run(tx, {
        email: normalizedEmail,
        email_verified: emailVerifiedInt,
        image: avatarUrl,
        display_name: finalDisplayName,
        updated_at: nowSeconds,
        user_id: payload.userId,
      })

      await insertOAuthAccount.run(tx, {
        id: crypto.randomUUID(),
        account_id: profile.id,
        provider_id: 'discord',
        user_id: payload.userId,
        access_token: tokenData.access_token ?? null,
        refresh_token: tokenData.refresh_token ?? null,
        access_token_expires_at: accessTokenExpiresAt,
        scope: tokenData.scope ?? DISCORD_SCOPES,
        created_at: nowSeconds,
        updated_at: nowSeconds,
      })

      await clearUserInviteTokens.run(tx, { user_id: payload.userId })
      await deleteUserLegacySessions.run(tx, { user_id: payload.userId })

      await tx.commit()
      break
    } catch (error) {
      if (tx && !tx.closed) {
        await tx.rollback().catch(() => {})
      }
      if (
        errorMatches(
          error,
          /SQLITE_BUSY|database is locked|cannot start a transaction within a transaction/i,
        ) &&
        attempt < MAX_BUSY_RETRIES
      ) {
        await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)))
        continue
      }
      if (errorMatches(error, /user\.email|user_email_unique/i)) {
        return {
          status: 'email_taken',
          kind: payload.kind,
          message: 'The email address on your Discord account is already in use.',
        }
      }
      throw error
    }
  }

  const authInstance = input.authInstance ?? (await import('./auth')).auth
  const ctx = await authInstance.$context
  const session = await ctx.internalAdapter.createSession(payload.userId)

  const sessionCookie = ctx.authCookies.sessionToken
  const signedSessionValue = await signBetterAuthCookieValue(session.token, ctx.secret)
  const sessionSetCookie = serializeSetCookieHeader(sessionCookie.name, signedSessionValue, {
    ...sessionCookie.attributes,
    maxAge: ctx.sessionConfig.expiresIn,
  })

  const secure =
    Boolean(sessionCookie.attributes.secure) ||
    normalizeOrigin(input.origin).startsWith('https://') ||
    process.env.NODE_ENV === 'production'

  const clearLegacyCookie = buildClearCookieHeader(LEGACY_AUTH_COOKIE_NAME, secure)
  const clearNonceCookie = buildClearCookieHeader(DISCORD_CLAIM_NONCE_COOKIE_NAME, secure)

  return {
    status: 'claimed',
    kind: payload.kind,
    userId: payload.userId,
    displayName: finalDisplayName,
    sessionCookieHeader: `${sessionCookie.name}=${signedSessionValue}`,
    setCookieHeaders: [sessionSetCookie, clearLegacyCookie, clearNonceCookie],
    redirectTo: '/',
  }
}
