import type { Client } from '@libsql/client'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError } from 'better-auth/api'
import { username } from 'better-auth/plugins'
import { tanstackStartCookies } from 'better-auth/tanstack-start'
import { dbAccount, dbSession, dbUser, dbVerification } from 'db'
import { drizzle } from 'drizzle-orm/libsql'

import { db } from './db'

export const SESSION_EXPIRES_IN_SECONDS = 60 * 60 * 24 * 180
export const SESSION_UPDATE_AGE_SECONDS = 60 * 60 * 24

export type DiscordAuthConfig = {
  clientId: string
  clientSecret: string
}

export type CreateAuthOptions = {
  baseURL?: string
  secret?: string
  includeTanStackCookies?: boolean
  discord?: DiscordAuthConfig
}

export function createAuth(client: Client, options: CreateAuthOptions = {}) {
  const authSchema = {
    user: dbUser,
    session: dbSession,
    account: dbAccount,
    verification: dbVerification,
  }
  const drizzleDb = drizzle({ client })
  const includeTanStackCookies = options.includeTanStackCookies ?? false
  const discordClientId = options.discord?.clientId ?? process.env.DISCORD_CLIENT_ID
  const discordClientSecret = options.discord?.clientSecret ?? process.env.DISCORD_CLIENT_SECRET

  return betterAuth({
    baseURL: options.baseURL ?? process.env.BETTER_AUTH_URL ?? 'http://localhost:3000',
    secret: options.secret ?? process.env.BETTER_AUTH_SECRET,
    database: drizzleAdapter(drizzleDb, {
      provider: 'sqlite',
      schema: authSchema,
    }),
    user: {
      fields: {
        name: 'displayName',
      },
      additionalFields: {
        isAdmin: {
          type: 'boolean',
          defaultValue: false,
          input: false,
        },
      },
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
    },
    ...(discordClientId && discordClientSecret
      ? {
          socialProviders: {
            discord: {
              clientId: discordClientId,
              clientSecret: discordClientSecret,
              disableImplicitSignUp: true,
            },
          },
        }
      : {}),
    account: {
      // Omit `trustedProviders` so Better Auth requires `verified: true` from Discord before
      // auto-linking on /login; `requireLocalEmailVerified: false` lets email+password claimed
      // Users (whose local email isn't separately verified) auto-link when Discord verifies it.
      accountLinking: {
        enabled: true,
        allowDifferentEmails: true,
        requireLocalEmailVerified: false,
      },
    },
    session: {
      expiresIn: SESSION_EXPIRES_IN_SECONDS,
      updateAge: SESSION_UPDATE_AGE_SECONDS,
    },
    databaseHooks: {
      user: {
        create: {
          before: async () => {
            throw new APIError('FORBIDDEN', {
              message: 'Public sign-up is disabled; an invite is required.',
            })
          },
        },
      },
    },
    plugins: [username(), ...(includeTanStackCookies ? [tanstackStartCookies()] : [])],
  })
}

export type AuthInstance = ReturnType<typeof createAuth>

export const auth = createAuth(db, { includeTanStackCookies: true })
