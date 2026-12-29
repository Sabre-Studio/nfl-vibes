import {
  deleteCookie,
  getCookie,
  getRequestHeaders,
  getRequestProtocol,
  setCookie,
} from '@tanstack/react-start/server'

import {
  buildDiscordClaimNonceCookieOptions,
  DISCORD_CLAIM_NONCE_COOKIE_NAME,
} from './discord-claim'

export const AUTH_COOKIE_NAME = 'nfl_vibes_auth'

const FOUR_HUNDRED_DAYS_SECONDS = 60 * 60 * 24 * 400

export function buildAuthCookieOptions(secure: boolean) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    path: '/',
    secure,
    maxAge: FOUR_HUNDRED_DAYS_SECONDS,
  }
}

export function readAuthCookie(): string | undefined {
  return getCookie(AUTH_COOKIE_NAME)
}

export function readRequestAuth(): { headers: Headers; authCookie: string | undefined } {
  return {
    headers: getRequestHeaders(),
    authCookie: readAuthCookie(),
  }
}

export function readRequestOrigin(): string {
  const headers = getRequestHeaders()
  const originHeader = headers.get('origin')
  const host = headers.get('x-forwarded-host') ?? headers.get('host')
  const protocol = headers.get('x-forwarded-proto') ?? getRequestProtocol() ?? 'http'
  return (
    originHeader ??
    (host ? `${protocol}://${host}` : (process.env.BETTER_AUTH_URL ?? 'http://localhost:3000'))
  )
}

export function writeAuthCookie(token: string): void {
  const secure = getRequestProtocol() === 'https' || process.env.NODE_ENV === 'production'
  setCookie(AUTH_COOKIE_NAME, token, buildAuthCookieOptions(secure))
}

export function writeDiscordClaimNonceCookie(nonce: string): void {
  const secure = getRequestProtocol() === 'https' || process.env.NODE_ENV === 'production'
  setCookie(DISCORD_CLAIM_NONCE_COOKIE_NAME, nonce, buildDiscordClaimNonceCookieOptions(secure))
}

export function clearAuthCookie(): void {
  const secure = getRequestProtocol() === 'https' || process.env.NODE_ENV === 'production'
  deleteCookie(AUTH_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure,
  })
}
