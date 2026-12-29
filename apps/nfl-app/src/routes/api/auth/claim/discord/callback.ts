import { createFileRoute } from '@tanstack/react-router'

import { readCookieFromHeaders } from '@/lib/auth-session'
import { db } from '@/lib/db'
import {
  buildClearCookieHeader,
  completeDiscordClaim,
  DISCORD_CLAIM_NONCE_COOKIE_NAME,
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
        const secure = url.protocol === 'https:' || process.env.NODE_ENV === 'production'
        const clearNonceHeader = buildClearCookieHeader(DISCORD_CLAIM_NONCE_COOKIE_NAME, secure)

        const oauthError = url.searchParams.get('error')
        if (oauthError) {
          return buildRedirectResponse('/login?error=discord_cancelled', [clearNonceHeader])
        }

        const code = url.searchParams.get('code')
        const state = url.searchParams.get('state')
        const nonceCookie = readCookieFromHeaders(request.headers, DISCORD_CLAIM_NONCE_COOKIE_NAME)

        const result = await completeDiscordClaim(db, {
          code,
          state,
          nonceCookie,
          origin: url.origin,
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
