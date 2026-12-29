import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClient, type Client } from '@libsql/client'

const pkgRoot = join(import.meta.dir, '..')

const LEGACY_SCHEMA_STATEMENTS = [
  `CREATE TABLE ref_team (
    id text PRIMARY KEY NOT NULL,
    short_name text NOT NULL,
    name text NOT NULL
  )`,
  `CREATE TABLE ref_division (
    id text PRIMARY KEY NOT NULL,
    name text NOT NULL,
    conference text NOT NULL
  )`,
  `CREATE TABLE ref_division_team (
    id text PRIMARY KEY NOT NULL,
    division_id text NOT NULL REFERENCES ref_division(id) ON DELETE CASCADE,
    team_id text NOT NULL REFERENCES ref_team(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE ref_game (
    id text PRIMARY KEY NOT NULL,
    season integer NOT NULL,
    week integer,
    kickoff_at integer,
    home_team_id text REFERENCES ref_team(id) ON DELETE CASCADE,
    away_team_id text REFERENCES ref_team(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE game_result (
    id text PRIMARY KEY NOT NULL REFERENCES ref_game(id) ON DELETE CASCADE,
    winning_team_id text REFERENCES ref_team(id) ON DELETE CASCADE,
    home_score integer NOT NULL,
    away_score integer NOT NULL,
    result_status text NOT NULL
  )`,
  `CREATE TABLE user (
    id text PRIMARY KEY NOT NULL,
    display_name text NOT NULL,
    is_admin integer DEFAULT false NOT NULL,
    created_at integer DEFAULT (unixepoch()) NOT NULL,
    updated_at integer DEFAULT (unixepoch()) NOT NULL
  )`,
  `CREATE TABLE user_session (
    id text PRIMARY KEY NOT NULL,
    user_id text NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    token_hash text NOT NULL,
    created_at integer DEFAULT (unixepoch()) NOT NULL
  )`,
  `CREATE UNIQUE INDEX user_session_token_hash_unique ON user_session (token_hash)`,
  `CREATE INDEX user_session_user_id_idx ON user_session (user_id)`,
  `CREATE TABLE league (
    id text PRIMARY KEY NOT NULL,
    name text NOT NULL,
    created_by text NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
    current_season integer,
    current_week integer,
    locks_at integer,
    bracket_locks_at integer
  )`,
  `CREATE TABLE player (
    id text PRIMARY KEY NOT NULL,
    league_id text NOT NULL REFERENCES league(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES user(id) ON DELETE RESTRICT,
    joined_at integer DEFAULT (unixepoch()) NOT NULL,
    invite_token_hash text
  )`,
  `CREATE UNIQUE INDEX player_league_user_unique ON player (league_id, user_id)`,
  `CREATE TABLE pick (
    id text PRIMARY KEY NOT NULL,
    player_id text NOT NULL REFERENCES player(id) ON DELETE CASCADE,
    game_id text NOT NULL REFERENCES ref_game(id) ON DELETE CASCADE,
    team_id text NOT NULL REFERENCES ref_team(id) ON DELETE CASCADE,
    created_at integer DEFAULT (unixepoch()) NOT NULL,
    invalidated_at integer,
    invalidated_reason text
  )`,
  `CREATE UNIQUE INDEX pick_current_player_game ON pick (player_id, game_id) WHERE invalidated_at is null`,
]

async function runDbPush(databaseUrl: string) {
  const proc = Bun.spawn([process.execPath, 'run', 'db:push'], {
    cwd: pkgRoot,
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  if (exitCode !== 0) {
    throw new Error(`db:push failed (exit ${exitCode})\nstdout:\n${stdout}\nstderr:\n${stderr}`)
  }
}

describe('non-destructive in-place schema upgrade', () => {
  let tmpDir: string
  let url: string
  let client: Client

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nfl-vibes-schema-upgrade-'))
    url = `file:${join(tmpDir, 'legacy.db')}`
    client = createClient({ url })

    await client.execute('PRAGMA foreign_keys = ON')
    for (const stmt of LEGACY_SCHEMA_STATEMENTS) {
      await client.execute(stmt)
    }

    // Populate legacy rows across all core tables.
    await client.execute(`INSERT INTO ref_team (id, short_name, name) VALUES
      ('BUF', 'Bills', 'Buffalo Bills'),
      ('KC', 'Chiefs', 'Kansas City Chiefs')`)
    await client.execute(`INSERT INTO ref_game (id, season, week, home_team_id, away_team_id) VALUES
      ('2026_01_KC_BUF', 2026, 1, 'BUF', 'KC')`)
    await client.execute(`INSERT INTO user (id, display_name, is_admin, created_at, updated_at) VALUES
      ('u-vic', 'Vic', 1, 1700000000, 1700000000),
      ('u-jesse', 'Jesse', 0, 1700000001, 1700000001)`)
    await client.execute(`INSERT INTO user_session (id, user_id, token_hash, created_at) VALUES
      ('us-1', 'u-vic', 'legacy-hash-vic', 1700000100)`)
    await client.execute(`INSERT INTO league (id, name, created_by, current_season, current_week) VALUES
      ('lg-1', 'Manning men', 'u-vic', 2026, 1)`)
    await client.execute(`INSERT INTO player (id, league_id, user_id, invite_token_hash) VALUES
      ('lg-1:u-vic', 'lg-1', 'u-vic', 'inv-vic'),
      ('lg-1:u-jesse', 'lg-1', 'u-jesse', 'inv-jesse')`)
    await client.execute(`INSERT INTO pick (id, player_id, game_id, team_id, created_at) VALUES
      ('pk-1', 'lg-1:u-vic', '2026_01_KC_BUF', 'BUF', 1700000200)`)
  })

  afterAll(() => {
    client.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  test('db:push extends legacy user table in-place and adds Better Auth tables without losing rows or FKs', async () => {
    await runDbPush(url)

    // Foreign key integrity must remain clean.
    const fkCheck = await client.execute('PRAGMA foreign_key_check')
    expect(fkCheck.rows).toHaveLength(0)

    // All legacy rows remain intact.
    const users = await client.execute(
      'SELECT id, display_name, is_admin, email, email_verified, image, username, display_username, created_at FROM user ORDER BY id',
    )
    expect(users.rows).toHaveLength(2)
    expect(users.rows[0]).toMatchObject({
      id: 'u-jesse',
      display_name: 'Jesse',
      is_admin: 0,
      email: null,
      email_verified: 0,
      image: null,
      username: null,
      display_username: null,
      created_at: 1700000001,
    })
    expect(users.rows[1]).toMatchObject({
      id: 'u-vic',
      display_name: 'Vic',
      is_admin: 1,
      email: null,
      email_verified: 0,
      image: null,
      username: null,
      display_username: null,
      created_at: 1700000000,
    })

    const sessions = await client.execute('SELECT id, user_id, token_hash FROM user_session')
    expect(sessions.rows).toEqual([
      expect.objectContaining({ id: 'us-1', user_id: 'u-vic', token_hash: 'legacy-hash-vic' }),
    ])

    const leagues = await client.execute('SELECT id, name, created_by FROM league')
    expect(leagues.rows).toEqual([
      expect.objectContaining({ id: 'lg-1', name: 'Manning men', created_by: 'u-vic' }),
    ])

    const players = await client.execute('SELECT id, league_id, user_id FROM player ORDER BY id')
    expect(players.rows).toHaveLength(2)

    const picks = await client.execute('SELECT id, player_id, game_id, team_id FROM pick')
    expect(picks.rows).toEqual([
      expect.objectContaining({
        id: 'pk-1',
        player_id: 'lg-1:u-vic',
        game_id: '2026_01_KC_BUF',
        team_id: 'BUF',
      }),
    ])

    // Better Auth tables exist.
    const tables = await client.execute(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session', 'account', 'verification') ORDER BY name`,
    )
    expect(tables.rows.map((r) => r.name)).toEqual(['account', 'session', 'verification'])

    // Unique indexes allow multiple NULLs (already proved above with u-vic and u-jesse)
    // and enforce uniqueness on non-NULL email and username.
    await client.execute(
      `UPDATE user SET email = 'vic@example.com', username = 'vic' WHERE id = 'u-vic'`,
    )
    await expect(
      client.execute(`UPDATE user SET email = 'vic@example.com' WHERE id = 'u-jesse'`),
    ).rejects.toThrow()
    await expect(
      client.execute(`UPDATE user SET username = 'vic' WHERE id = 'u-jesse'`),
    ).rejects.toThrow()
  }, 60_000)
})
