import { createFileRoute, redirect, useRouter } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'

import { InviteEntryView } from '@/components/invite-entry-view'
import {
  clearAuthCookie,
  readRequestAuth,
  readRequestOrigin,
  writeDiscordClaimNonceCookie,
} from '@/lib/auth-cookie'
import { db } from '@/lib/db'
import { startInviteDiscordClaim } from '@/lib/discord-claim'
import { handleJoinLoad, handleJoinSubmit } from '@/lib/join-handlers'

const loadInvite = createServerFn({ method: 'GET' })
  .validator((input: { token: string }) => z.object({ token: z.string() }).parse(input))
  .handler(async ({ data }) => {
    return handleJoinLoad(db, data.token, readRequestAuth())
  })

const submitInvite = createServerFn({ method: 'POST' })
  .validator(
    (input: {
      token: string
      displayName: string
      email: string
      username: string
      password: string
    }) =>
      z
        .object({
          token: z.string(),
          displayName: z.string(),
          email: z.string(),
          username: z.string(),
          password: z.string(),
        })
        .parse(input),
  )
  .handler(async ({ data }) => {
    const requestAuth = readRequestAuth()
    return handleJoinSubmit(db, data, {
      authInput: requestAuth,
      headers: requestAuth.headers,
      clearLegacyCookie: clearAuthCookie,
    })
  })

const startInviteDiscord = createServerFn({ method: 'POST' })
  .validator((input: { token: string; displayName: string }) =>
    z.object({ token: z.string(), displayName: z.string() }).parse(input),
  )
  .handler(async ({ data }) => {
    const result = await startInviteDiscordClaim(db, {
      rawToken: data.token,
      displayName: data.displayName,
      origin: readRequestOrigin(),
      authInput: readRequestAuth(),
    })

    if (result.status === 'ok') {
      writeDiscordClaimNonceCookie(result.nonceCookieValue)
      return {
        status: 'ok' as const,
        authorizeUrl: result.authorizeUrl,
      }
    }

    return result
  })

export const Route = createFileRoute('/join/$token')({
  loader: async ({ params }) => {
    const result = await loadInvite({ data: { token: params.token } })
    if (result.kind === 'redirect') {
      throw redirect({ to: '/' })
    }
    return result.state
  },
  component: JoinRouteComponent,
})

function JoinRouteComponent() {
  const { token } = Route.useParams()
  const state = Route.useLoaderData()
  const router = useRouter()

  return (
    <InviteEntryView
      key={token}
      state={state}
      onSubmit={(values) => submitInvite({ data: { token, ...values } })}
      onContinueWithDiscord={(displayName) =>
        startInviteDiscord({ data: { token, displayName } })
      }
      onEntered={() => {
        void (async () => {
          await router.invalidate()
          await router.navigate({ to: '/' })
        })()
      }}
    />
  )
}
