# NFL Vibes

A private, invitation-based NFL pick'em web app for friend **Leagues**, built for the 2026 NFL Season to replace hand-tracked notebook picks.

Players enter through personal Invite Links, pick winners for each Week before Lock, compare weekly and Season Records on the League leaderboard, explore live per-Player Projected Standings and Playoff Projections computed with official NFL tiebreakers, fill out and compare a live-reseeded postseason Bracket, and browse full Pick History across the League.

> Domain terminology follows [`GLOSSARY.md`](GLOSSARY.md): **League** always refers to a private pick'em circle, and **the NFL** refers to the football institution.

## Features

- **Weekly Picks & Locks (`/picks`)** — Pick winners for the current Week and any future Week (desktop keyboard navigation + phone-first layout, deliberate-blank review pass, and one bulk save). Every Week shares one Lock at the earlier of Thursday 1:00 PM ET or the Week's earliest kickoff; passed Locks never reopen. All Current Picks are visible across the League, and every edit preserves Pick History.
- **Leaderboard & Records (`/`)** — Weekly (defaulting to the latest graded Week) and Season-cumulative Records (`W-L-A`), ranked by points (1 point per correct Pick; ties share rank). Grades are derived on read rather than stored in a ledger ([ADR 0002](docs/adr/0002-derived-grading.md)); Absent Picks earn 0 points and are excluded from accuracy, while tied NFL games score 0 and count as attempts.
- **Projected Standings & Playoff Projection (`/standings`)** — Live per-Player simulation built from actual Game Results plus that Player's Current Picks for unplayed Games. Computes division and conference standings and seeds the 7-team playoff field per conference using official NFL tiebreakers through Strength of Victory and Strength of Schedule (with deterministic fallback and tiebreaker attribution), plus deltas against actual NFL standings.
- **Playoff Bracket (`/bracket`)** — A 13-game postseason Bracket available immediately against each Player's Playoff Projection with NFL reseeding, progressive actuals, selective pre-Lock cascade invalidation when Projected Matchups shift, Duel (1-on-1) and League consensus views, and one Bracket Lock at the first Wild Card kickoff.
- **Pick History (`/history`)** — Append-only revision timeline across regular-season Weeks and postseason rounds, grouped by operation timestamp to show Initial Picks, Pick changes, Administrator overrides, and Matchup-changed cascades.
- **Invite-Link Entry (`/join/:token`)** — Passwordless, cookie-backed User sessions entered via per-Player Invite Links (hashed at rest; no accounts, passwords, or self-join).
- **Administrator Desk (`/admin`)** — Desktop-only surface gated by `user.is_admin` for staging and atomically committing on-behalf Pick replacements and global Game Results without reopening Locks.

## Architecture & Tech Stack

- **Web App**: [TanStack Start](https://tanstack.com/start) (React 19, React Compiler, TanStack Router, TanStack Query, TanStack Form, TanStack Table), Tailwind CSS v4, `@ui-sdk/react` + shadcn UI, Jotai, Vite 8
- **Database & Queries**: SQLite / libSQL via `@libsql/client` and Drizzle ORM (`drizzle-kit push`, no committed migrations), plus Reylo for typed `.sql` queries — local SQLite file in development/tests, Turso Cloud in production ([ADR 0001](docs/adr/0001-sqlite.md), [ADR 0004](docs/adr/0004-vercel-turso.md))
- **Runtime & Hosting**: Deployed to Vercel via `nitro/vite` (Node.js Fluid compute) backed by Turso Cloud; Bun is used as the local package manager, script runner, and test runner
- **Tooling**: TypeScript 7, Oxlint, Oxfmt
- **External Data**: On-demand ESPN scoreboard JSON adapter for schedule and final-result sync, with manual Administrator entry as fallback (no background polling, live in-game scores, or stored provider IDs)

## Repository Structure

```text
nfl-vibes/
├─ apps/
│  └─ nfl-app/                 # TanStack Start web application
│     ├─ src/
│     │  ├─ routes/            # /, /picks, /standings, /bracket, /history, /admin, /join/$token
│     │  ├─ lib/               # Domain operations, projection & bracket engines, Reylo .sql queries
│     │  └─ components/        # UI components & design prototypes
│     └─ tests/                # Domain, engine, and handler tests (bun test)
├─ pkgs/
│  └─ db/                      # Drizzle SQLite/libSQL schema, client, seed/reset/backfill scripts
├─ docs/
│  ├─ adr/                     # Architecture Decision Records (0001–0004)
│  ├─ research/                # Official NFL tiebreakers & NFL data source research
│  └─ agents/                  # Issue tracker, triage, and domain documentation conventions
├─ GLOSSARY.md                 # Authoritative domain vocabulary
└─ package.json                # Bun workspace root
```

## Local Development

### Prerequisites

- [Bun](https://bun.sh) (v1.4+)

### 1. Install dependencies

```bash
bun install
```

### 2. Configure environment variables

Create local `.env` files pointing both packages at the same local SQLite file:

**`apps/nfl-app/.env`**

```dotenv
DATABASE_URL=file:./nfl.db
```

**`pkgs/db/.env`**

```dotenv
DATABASE_URL=file:../../apps/nfl-app/nfl.db
INVITE_SEED_SECRET=your-local-dev-secret
```

`INVITE_SEED_SECRET` keeps seeded `/join/<token>` URLs deterministic across local database resets. For remote Turso Cloud operations (`*:prod` scripts), place `DATABASE_URL=libsql://...`, `DATABASE_AUTH_TOKEN=...`, and `INVITE_SEED_SECRET=...` in `pkgs/db/.env.turso`.

### 3. Push schema & seed the database

```bash
# Push the Drizzle schema to the local SQLite database
bun --cwd pkgs/db run db:push

# Reset and seed NFL reference data, schedule, launch League/invites, picks, and results
bun --cwd pkgs/db run db:reset
```

`db:reset` prints the seeded `/join/<token>` Invite Links for local sign-in. Individual scripts (`db:seed`, `db:picks`, `db:results`, `db:clear`) and their `:prod` counterparts are defined in [`pkgs/db/package.json`](pkgs/db/package.json).

### 4. Start the app

```bash
bun --cwd apps/nfl-app run dev
```

The app runs at `http://localhost:3000`.

### 5. Run checks & tests

```bash
# Tests
bun --cwd apps/nfl-app run test
bun --cwd pkgs/db run test

# Typecheck, lint, and formatting
bun --cwd apps/nfl-app run typecheck
bun --cwd apps/nfl-app run lint
bun --cwd apps/nfl-app run fmt:check
```

## Documentation & Decisions

- **Domain Glossary**: [`GLOSSARY.md`](GLOSSARY.md)
- **Architecture Decision Records**:
  - [ADR 0001 — SQLite as the database](docs/adr/0001-sqlite.md)
  - [ADR 0002 — Grades derived on read, no grading ledger](docs/adr/0002-derived-grading.md)
  - [ADR 0003 — Hosting on Cloudflare Workers with D1](docs/adr/0003-cloudflare-workers-d1.md) _(superseded by ADR 0004)_
  - [ADR 0004 — Hosting on Vercel with Turso Cloud](docs/adr/0004-vercel-turso.md)
- **Research**:
  - [NFL Playoff Seeding & Tiebreaking Rules](docs/research/nfl-tiebreakers.md)
  - [NFL Data Sources](docs/research/nfl-data-sources.md)

## Project Status & Roadmap

Core pick'em, leaderboard, live Projected Standings, Playoff Projection, Bracket picking/comparison, Pick History, Invite Link entry, and Administrator Pick/Result staging are implemented (19 of 23 tickets from the 2026 launch spec).

Active issue tracking lives in Linear under **NFL Vibes** (`P-SAB-4`, team `SAB`), with archived design history and the full 2026 implementation spec on GitHub (`#1` Wayfinder map, `#24` Implementation spec). Remaining backlog items in Linear:

- **`SAB-12`** — Expose Season schedule refresh in the Administrator desk
- **`SAB-14`** — Sync the current Week from ESPN and advance the League Week pointer
- **`SAB-13`** — Add self-service League creation and multi-League membership routing
- **`SAB-15`** — Add Owner roster management, Invite Link re-issue, and League settings
