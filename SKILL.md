---
name: herdr-swarm
description: >-
  Orchestrate a multi-agent Claude Code swarm inside Herdr (herdr-core `hc` +
  herdr-app) with a shared append-only message board, @mention wakeup doorbells,
  role-isolated Herdr templates (coordinator, worker, verifier, helper, monitor,
  narrator), git worktree isolation, channel routing, stall monitoring, and a
  native Herdr `swarm-board` panel. Use this skill whenever the user asks for a
  swarm, herdr-swarm, 蜂群, 多 Agent 并行协作, or whenever a complex coding,
  debugging, research, or UI task splits into parallel independent workstreams
  that benefit from concurrent Claude Code authors paired with an independent
  read-only verifier inside Herdr.
---

# Herdr Swarm (`herdr-swarm`)

Run a coordinated team of interactive **Claude Code** agents inside **Herdr** (`herdr-core` / `hc` + `herdr-app`), collaborating through a file-backed shared message board (`~/.local/share/herdr-swarm/<swarm-id>/`) and waking each other on demand via `hc send`.

This skill maps the full multi-role swarm architecture onto Herdr primitives:
- **Role isolation via Herdr templates** (`~/.config/herdr-core/templates/swarm-*.md`: `swarm-verifier` uses `command: codex --no-daemon --approve-for-me`, and other roles use `command: claude`).
- **Deterministic board & wakeup engine** (`scripts/swarmctl.py`): atomic `board.jsonl`, `members.json`, `channels.json`, `plan.json` / `view.json`, git worktrees, `@mention` doorbells via `hc send`, and 5-category stall diagnosis.
- **Native Herdr visualization** (`swarm-board` mod in `~/.config/herdr-app/mods/swarm-board/`): Board (search, filters, follow, `#seq` citations, channels), Members (Coordinator / Active / Standing by / Retired with live OSC 7501 status & 1-click Peek/Focus), Graph (curved weighted `@mention` graph with timeline replay), and Overview (when `plan.json` / `view.json` exists).

## Prerequisites & Setup Check

Before launching a swarm:
1. Check if `$HC_TERMINAL_ID` is set. If you are running outside Herdr, confirm with the user once this session that they want `hc` to spawn interactive Claude Code terminals.
2. Verify the Herdr templates are installed:
   ```sh
   hc templates --json
   ```
   You should see `swarm-coordinator`, `swarm-worker`, `swarm-verifier`, `swarm-helper`, `swarm-monitor`, and `swarm-narrator` with `error: null`. If missing, run `<skill-dir>/scripts/install.sh` (with user approval if modifying `~/.config/`).
3. Define `SWARMCTL="python3 <skill-dir>/scripts/swarmctl.py"` (using the absolute path to this skill's `scripts/swarmctl.py`).

## Coordinator Mindset: Delegate, Don't Execute Inline

When you orchestrate a swarm, **you are the Coordinator**: the user talks to you, and workers talk to you and to each other on the board.

- **Send all technical execution to workers.** Coding, investigations, builds, test runs, review fixes, and git conflict work go to spawned Claude Code workers — not your own turn. A coordinator buried in code edits or long commands stops watching the board, and an unwatched swarm quietly stalls. Quick read-only lookups to answer the user directly are fine.
- **Keep your own turns short.** Read board updates, judge results, route the next `#seq` handoff, answer the user, and finish your turn.
- **Never take over `monitor` or `narrator` duties.** Those run in dedicated templates with strict read-only boundaries.

## Mandatory Human Authorization (Hard Gate)

No agent in the swarm (coordinator, worker, helper, or verifier) may execute any of the following high-risk actions without **explicit human authorization** first:
- **生产环境变更 (Production changes):** production deployments, live service restarts/rollouts, production config/feature-flag flips, or production data edits.
- **不可逆数据库 / IaC 操作 (Irreversible DB / IaC):** destructive schema/data migrations (`DROP`, `TRUNCATE`, irreversible backfills), `terraform apply`/`destroy`, destructive cluster/cloud infrastructure mutations.
- **主干分支合并 (Trunk branch merges):** merging, cherry-picking, rebasing, or pushing into trunk/release branches (`main`, `master`, `release*`). Worktree authors must commit and pass `@verifier` on their isolated `swarm/<id>/<member>` branches; **never auto-merge into trunk without user approval**.
- **密钥与 IAM 变更 (Secrets & IAM):** creating, rotating, deleting, or editing secrets, credentials, tokens, certificates, SSH/API keys, or IAM roles/policies/permissions.
- **白名单外命令与外网写操作 (Non-allowlisted commands & external writes):** non-allowlisted or destructive shell commands, and external network write operations (`git push`, remote API `POST`/`PUT`/`PATCH`/`DELETE`, publishing packages/releases, modifying remote PRs/issues/webhooks).

**Required Escalation Flow:**
1. **Workers / Verifiers / Helpers** must STOP before executing any gated action and post `[approval-needed]` to `@coordinator` (helpers escalate to `@<ADDED_BY>` first), stating: exact action/command, target branch/environment, impact/risk, and rollback plan — then park idle (`waiting`).
2. **Coordinator** must pause, present the exact operation (for trunk merges: verified branches, commits, and test evidence) to the user, and wait for explicit approval before executing or authorizing the worker to continue.

## Quick-Start Coordinator Workflow

### 1. Size and Decompose Without Collisions
Split the goal into pieces that do not collide on the same files. Two authors editing the same file is a design bug to eliminate up front, not something to resolve later.
- **Lean roster:** Start with the count of genuinely independent pieces (typically **2–4 workers**) plus **1 read-only verifier** (`--role verifier`). Every extra worker burns tokens and adds board chatter.
- **Workspaces:** Give concurrent code authors `--workspace worktree` (creates an isolated git worktree under `~/.herdr/worktrees/<repo>/swarm-<id>-<name>` matching Herdr's settings). Keep readers, researchers, verifiers, monitor, and narrator on `--workspace inherit`.
- **Channels:** With more than ~8 workers or 2+ independent work areas, create area channels before adding workers so `main` stays quiet and workers are not woken by unrelated chatter.

### 2. Initialize the Swarm
```sh
$SWARMCTL init --title "Short descriptive title" --repo /path/to/repo --overview-mode pane
```
Record the returned `swarm_dir` (`export SWARM_DIR=...`).
- Default `--overview-mode pane`: you write `plan.json` and the `swarm-board` mod renders Overview from `plan.json` + board + live `hc` statuses (do **not** add a `narrator` unless the user explicitly asks for one).
- Optional `--overview-mode narrator`: add a dedicated `narrator` member to synthesize `view.json` / `prefs.md` / optional `view.html`. See [references/overview-and-narrator.md](references/overview-and-narrator.md).

Create area channels if needed:
```sh
$SWARMCTL channel create --dir "$SWARM_DIR" --channel parser --topic "Lexer and parser refactor"
```

### 3. Spawn Workers, Verifier, and Monitor
Name workers for their job (`parser`, `api`, `verifier`, `docs`) — never generic names like `agent-1`. Names must match `^[a-z0-9][a-z0-9_-]{0,23}$` and cannot be `all`, `coordinator`, or `coordinator-*`.

Every brief is **both public on the board and the worker's entire cold-start context** (new Claude Code sessions have not seen your conversation with the user). State clearly:
1. Exact ownership scope and forbidden paths.
2. Essential context the worker cannot easily infer.
3. Exact verification/handoff target (e.g., `@verifier`) and `[done]` completion format.
4. For UI-visible work, instruct authors to include `Screenshot: <abs_path> | <=10 words` on its own line.

```sh
# Concurrent author in an isolated git worktree
$SWARMCTL add --dir "$SWARM_DIR" --name parser --role worker --workspace worktree \
  --brief "You own src/parser/. Fix the 3 failing cases in tests/parser_test.py without editing tests. Commit on your worktree branch, then post '@verifier please verify #seq on branch ...'. Tag @coordinator [done] only after verifier signs off or if blocked."

# Read-only verifier on inherit workspace
$SWARMCTL add --dir "$SWARM_DIR" --name verifier --role verifier --workspace inherit \
  --brief "You are the read-only verifier for parser and api. Inspect their worktree diffs and run the full test suite. Never edit author files: report defects directly to @<author>, or post '@coordinator [done] #<seq> verified: ...' when all checks pass."

# Stall monitor (always add unless user opts out)
$SWARMCTL add --dir "$SWARM_DIR" --name monitor --role monitor --workspace inherit \
  --brief "You are this swarm's stall monitor. Start the 3-minute ticker and post only to break a confirmed global stall."
```

**Batch / Sharded Pools:** When the user asks for multiple copies or sharded slices under one role, pass `--count N` or repeated `--task "<slice>"` to spawn `<name>-1..k`. Addressing `@<name>` wakes the whole group; `@<name>-1` targets one copy.

**Check launch readiness:** Inspect `added[].first_message.sent` and `first_message.started` in the JSON response. If `sent` is `false` (or `started` remains `false` after recovery), the agent did not begin processing the opening brief (for example, a workspace trust dialog is waiting). Run `hc read <terminal_name>`, resolve readiness safely (ask the user if it is a permission/trust prompt), then deliver the brief. Do not blindly resend before reading.

### 4. Publish `plan.json` and Report to the User
In default `pane` mode, write `plan.json` right after adding the initial workers (rewrite only when workers, tasks, or the goal change — never put transient status or blockers inside `plan.json`):
```sh
$SWARMCTL plan-set --dir "$SWARM_DIR" --json '{
  "goal": {"title": "Fix parser and API edge cases", "line": "Implement fixes in worktrees, then verify test suite."},
  "tasks": {"parser": "Fix parser failing cases", "verifier": "Verify worktree diffs and tests"},
  "threads": [
    {"id": "t-parser", "title": "Parser fixes", "goal": "All parser unit tests pass cleanly.", "tasks": ["parser", "verifier"]}
  ]
}'
```

**Do not auto-open the `swarm-board` panel when starting a swarm.** Let the user open it on demand (via the Herdr toolbar `Swarm` button or Command Palette → `Open Swarm Board`). Only run `$SWARMCTL board-open --dir "$SWARM_DIR" --mode overlay|tab|split` if the user explicitly asks you to open the panel.
Tell the user the swarm title, roster, and current status so they can open the board whenever needed.

### 5. Coordinate Loop (Read → Judge → Route → Report)
Workers park at their Claude Code idle prompt between turns (zero token burn) and wake when `swarmctl post` sends an `hc send` doorbell.

```sh
$SWARMCTL status --dir "$SWARM_DIR" --json
$SWARMCTL read --dir "$SWARM_DIR" --as coordinator --since <LAST>
$SWARMCTL post --dir "$SWARM_DIR" --as coordinator "@verifier check #4 and #6"
```

Core coordination rules:
- **Cite `#seq`, never copy-paste:** Always point peers to earlier board posts by number (`@verifier check #4`) rather than summarizing or pasting one worker's output into another's prompt.
- **`@name` is a wakeup doorbell, never a CC:** Mention only who must act next. Peer pipelines (`author <-> verifier`) hand off directly without pinging `@coordinator` on every intermediate turn.
- **Wait without polling:** When you have answered the user, simply end your turn — incoming `@coordinator` posts arrive via `hc send` (`<hc from="...">`). If you have nothing to tell the user and need the next event inside the same turn, use `hc wait --children any` or `$SWARMCTL wait --dir "$SWARM_DIR" --as coordinator --since <LAST>` (never `sleep` loops).
- **Handle `blocked` terminals safely:** Because templates run interactive agent CLIs (`claude` / `codex --no-daemon --approve-for-me`), a member may pause on a permission dialog (`state: "blocked"`). `swarmctl post` intentionally refuses to force-type into a blocked terminal. Inspect with `hc read <terminal>`, then ask the user or invite them to Peek (`terminal.peek`) / attach (`hc attach <terminal>`) in Herdr.
- **Act on `[stall]` immediately:** When `monitor` posts `@coordinator [stall] ...`, read the cited `#seq`s and unblock the swarm in that same turn. Never reply to `monitor` on the board.

### 6. Land Changes and Close the Swarm
1. **Verify first, then request human authorization before trunk merge:** Have each `worktree` author commit on its `swarm/<short-id>/<member>` branch and pass `@verifier`. **Before merging or cherry-picking into a trunk branch (`main`/`master`/`release*`) or pushing to remote**, stop and ask the user for explicit authorization with the verified branches, commits, and test evidence. Only merge after approval.
2. **Clean up worktrees & orphaned helpers safely:** Once approved changes are landed (or if the user defers merging, pass `--keep-worktree` so branch commits are preserved), retire finished workers cleanly (`$SWARMCTL kill --dir "$SWARM_DIR" --name <worker>`). `swarmctl kill` blocks worktree removal if uncommitted or unmerged commits remain unless `--force` or `--keep-worktree` is given, and does not automatically kill a worker's helpers unless `--cascade` is passed — always check `orphaned_helpers`.
3. **Post the un-mentioned `[done]` summary:** Before presenting your final report to the user, post a single line to `main` with **no `@mentions`**:
   ```sh
   $SWARMCTL post --dir "$SWARM_DIR" --as coordinator --channel main "[done] Parser and API fixes verified (#14) and merged to main."
   ```
   This marks the swarm `done` in `meta.json` and causes `monitor` to stop its ticker and enter dormancy.
4. **Stop monitor ticker / retire remaining terminals** once the user is satisfied (never kill `monitor` or `narrator` mid-swarm unless asked):
   ```sh
   $SWARMCTL monitor-stop --dir "$SWARM_DIR"
   ```

## When to Read the Bundled References

Load these only when you need their exact rules:
- **[references/protocol.md](references/protocol.md)** — Full addressing/mention rules (`@name`, `@prefix`, `@all`, `@#channel`), channel visibility & archiving, live state machine, `blocked`/error/restart recovery, and git worktree landing flow.
- **[references/overview-and-narrator.md](references/overview-and-narrator.md)** — `plan.json` (`pane` mode) vs `view.json` / `view.html` / `prefs.md` (`narrator` mode) schemas, `Screenshot:` progress reel rules, and the `@narrator user feedback:` relay protocol.
- **[references/monitor-stall-rules.md](references/monitor-stall-rules.md)** — All 5 stall root causes, anti-spam throttling (3-tick cooldown / 3-alert cap), dormancy triggers, and server-restart resume rules.
