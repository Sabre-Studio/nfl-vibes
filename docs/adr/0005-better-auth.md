---
status: accepted
---

# Better Auth for Invite-Gated Identity

Superseding the *"Invite-link cookie identity (no accounts)"* decision carried forward in [ADR 0004](./0004-vercel-turso.md), **NFL Vibes** adopts **Better Auth** over the existing Drizzle + `@libsql/client` (Turso/SQLite) database and TanStack Start runtime (`tanstackStartCookies()`). Authentication supports **email + password** (with the `username` plugin, `requireEmailVerification: false`, and zero outbound email) plus **Discord OAuth**, while remaining **invite-gated** and preserving every existing User, Player, League, and Pick row untouched.

## Considered Options

- **Keep Invite-Link cookie auth only**: zero dependencies, but passwordless links are weak across devices and offer no proper sign-in, sign-out, or OAuth identity.
- **Separate `auth_user` table linked via FK on `user`**: avoids nullable auth columns on `user`, at the cost of maintaining two user tables and an extra join on every session check.
- **Hard cutover (drop `user_session` on deploy)**: simpler runtime, but immediately locks out all live Players mid-season until they re-enter via Invite Links.
- **Add an outbound email provider for verification and password resets**: unnecessary operational overhead and cost for a private friend league.

## Consequences

- **In-place `user` table extension**: Better Auth maps directly onto the existing `user` table (`user.name -> display_name`, `is_admin` as an `additionalField`), adding nullable `email`, `email_verified`, `image`, `username`, and `display_username` columns alongside Better Auth's `session`, `account`, and `verification` tables. Existing `player.user_id`, `league.created_by`, and `pick.player_id` foreign keys remain untouched, and SQLite adds the new columns in-place without rebuilding `user`.
- **Display Name stays separate from Username**: `display_name` continues to identify Players on leaderboards and Pick History; `username` is strictly a unique sign-in handle alongside `email`.
- **Transition and claim for existing Users**: Session resolution checks Better Auth first and falls back to legacy `user_session` (`nfl_vibes_auth`) cookies for unclaimed Users so no live Player is locked out on deploy. Signed-in unclaimed Users see an in-app prompt to claim their identity; `/join/$token` requires claiming with credentials (email + username + password, or Continue with Discord) so no new legacy cookie sessions are created. Claiming attaches credentials to the existing `user.id`, invalidates that Player's Invite Link, and retires their legacy `user_session` rows.
- **Invite-gated Discord + account linking**: Discord uses `disableImplicitSignUp: true` and a user-creation guard so uninvited visitors cannot create new Users from `/login`. Claiming supports Discord directly or email + username + password; signed-in Users can explicitly link Discord with a different email (`allowDifferentEmails: true`), and `/login` auto-links Discord only when Discord returns a verified email matching an existing claimed User.
- **No outbound email; Admin-assisted password resets**: `requireEmailVerification: false` removes email from sign-up. Forgotten passwords are recovered via an `/admin` action that generates a single-use, expiring reset link (e.g., 1 hour) for the Administrator to share directly with the User.
- **Season-long sessions**: Better Auth sessions use a 180-day rolling expiration so weekly pickers stay signed in across the NFL season while still supporting explicit sign-out.
