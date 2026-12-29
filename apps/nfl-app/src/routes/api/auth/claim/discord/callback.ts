import { createFileRoute } from '@tanstack/react-router'

import { LEGACY_AUTH_COOKIE_NAME, readCookieFromHeaders } from '@/lib/auth-session'
import { db } from '@/lib/db'
import {
  buildClearCookieHeader,
  cancelDiscordClaim,
  completeDiscordClaim,
  DISCORD_CLAIM_NONCE_COOKIE_NAME,
  resolveCallbackOrigin,
} from '@/lib/discord-claim'

function buildRedirectResponse(location: string, setCookieHeaders: string[]): Response {
  const headers = new Headers({ location })
  for (const cookie of setCookieHeaders) {
    headers.append('set-cookie', cookie)
  }
  return new Response(null, { status: 302, headers })
}

export const Route = createFileRoute('/api/auth/claim/discord/callback')({
  server: {
    handlers: {
      GET: async ({ request }: { request: Request }) => {
        const url = new URL(request.url)
        const origin = resolveCallbackOrigin(request)
        const secure = origin.startsWith('https://') || process.env.NODE_ENV === 'production'
        const clearNonceHeader = buildClearCookieHeader(DISCORD_CLAIM_NONCE_COOKIE_NAME, secure)

        const state = url.searchParams.get('state')
        const oauthError = url.searchParams.get('error')
        if (oauthError) {
          const cancelled = await cancelDiscordClaim(db, {
            state,
            legacyAuthCookie: readCookieFromHeaders(request.headers, LEGACY_AUTH_COOKIE_NAME),
          })
          return buildRedirectResponse(cancelled.redirectTo, [clearNonceHeader])
        }

        const code = url.searchParams.get('code')
        const nonceCookie = readCookieFromHeaders(request.headers, DISCORD_CLAIM_NONCE_COOKIE_NAME)

        const result = await completeDiscordClaim(db, {
          code,
          state,
          nonceCookie,
          origin,
        })

        if (result.status === 'claimed') {
          return buildRedirectResponse(result.redirectTo, result.setCookieHeaders)
        }

        const errorPath = result.kind === 'in-app' ? '/claim' : '/login'
        const errorCode =
          result.status === 'discord_already_linked'
            ? 'discord_already_linked'
            : result.status === 'email_taken'
              ? 'discord_email_taken'
              : result.status === 'expired'
                ? 'discord_claim_expired'
                : result.status === 'already_claimed' || result.status === 'invite_used'
                  ? 'already_claimed'
                  : 'discord_claim_failed'

        return buildRedirectResponse(`${errorPath}?error=${errorCode}`, [clearNonceHeader])
      },
    },
  },
})
