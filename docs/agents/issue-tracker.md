# Issue tracker: Linear

Issues and specs for this repo live in Linear under the **NFL Vibes** project (`P-SAB-4`) in team **Sabre Studio** (`SAB`). Use the `linear` MCP server tools for all operations.

- **Team**: `Sabre Studio` (key: `SAB`, id: `9c5f529d-9a5b-458c-8bd7-df1079d9e3e8`)
- **Project**: `NFL Vibes` (identifier: `P-SAB-4`, id: `cd4b2777-3eb0-4e57-a2c5-42f4784053d6`)

## Conventions

- **Create an issue**: `CreateIssue` with `team: { id: "9c5f529d-9a5b-458c-8bd7-df1079d9e3e8" }` and `project: { id: "cd4b2777-3eb0-4e57-a2c5-42f4784053d6" }`, plus `title`, `description`, and any `labels` / `parent`.
- **Read an issue**: `RetrieveEntities` (or `SearchEntities` by identifier like `SAB-12` or title) and `QueryIssueActivity` for comments/history.
- **List issues**: `ListIssues` with `view: { type: "Project", projectId: "cd4b2777-3eb0-4e57-a2c5-42f4784053d6" }` and optional `filter` (status, labels, assignee).
- **Make an issue a sub-issue of a parent**: set `parent: { id: "<parent-uuid>" }` on `CreateIssue` or `UpdateIssue`.
- **Blocking**: use Linear's native issue relations via `relationships` (`{ isBlockedBy: "<uuid>" }` / `{ isBlocking: "<uuid>" }`) on `CreateIssue` or `UpdateIssue`. A ticket is unblocked when every blocker is in a completed or canceled state.
- **Count open blockers**: inspect the issue's blocking relations and count those whose state type is not `completed` or `canceled`.
- **Comment on an issue**: `PostComment` with `target: { type: "Issue", id: "<issue-uuid>" }` and Markdown `body`.
- **Apply / remove labels**: `UpdateIssue` (look up label IDs with `ListIssueLabels` using `view: { type: "Workspace" }`).
- **Close**: post the explanation with `PostComment`, then `UpdateIssue` to set `state: { type: "completed" }` (or `{ type: "canceled" }` for wontfix).

## Pull requests as a triage surface

**PRs as a request surface: no.**

## When a skill says "publish to the issue tracker"

Create a Linear issue in the **NFL Vibes** project (`P-SAB-4`) on team **Sabre Studio** (`SAB`).

## When a skill says "fetch the relevant ticket"

Read it as in **Read an issue** above.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue in **NFL Vibes** labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body.
- **Child ticket**: an issue linked to the map via `parentId`. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: Linear's native `blockedBy` / `blocks` relations (see **Blocking** above).
- **Frontier query**: list the map's open children, drop any with an open blocker or an assignee; first in map order wins.
- **Claim**: `UpdateIssue` to assign to the current user (`GetCurrentUser`), the session's first write.
- **Resolve**: `PostComment` with the answer, `UpdateIssue` to move the state to `Done`, then append a context pointer (gist + link) to the map's Decisions-so-far.
