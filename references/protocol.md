# Herdr Swarm Protocol Reference

Detailed rules for addressing, multi-channel isolation, member state transitions, recovery, and git worktrees in `herdr-swarm`.

## 1. Member Naming & Replacement
- Format: `^[a-z0-9][a-z0-9_-]{0,23}$` (lowercase, starts with letter or digit, max 24 chars).
- Reserved: `all`, `coordinator`, and any `coordinator-*`.
- **No name reuse after `kill`:** Killed names stay in `members.json` as `state: "killed"`. If replacing a retired member, use a numbered suffix (`parser-2`, `monitor-2`, `narrator-2`).
- **Prefix matching (`strip_shard_suffix`):** Trailing `-\d+` is stripped when resolving `@mentions`. Thus:
  - `@researcher` wakes `researcher-1`, `researcher-2`, … while `@researcher-1` wakes only copy 1.
  - `@narrator` still reaches `narrator-2` after a replacement; `@monitor` still reaches `monitor-2`.

## 2. Addressing & Wakeup Doorbells (`@mention`)
`swarmctl.py post` parses mentions with word boundaries and dispatches `hc send` wakeups only to matched live, non-blocked terminals:

| Token | Behavior | When to Use |
|---|---|---|
| `@name` / `@prefix` | Cross-channel wakeup to matching member(s) | Default for 90% of posts: direct peer handoffs and assignments |
| `@all` | Cross-channel wakeup to all live task workers/verifiers/coordinator (skips monitor/narrator noise) | Rare: swarm-wide rules, shared interface changes, global decisions |
| `@#channel` | Cross-channel wakeup to all subscribers of `#channel` + coordinator/narrator (rejects `@#main`, ignores unknown/archived channels) | Cross-area questions (`@#parser is the AST frozen?`) instead of `@all` |
| No `@` | Logged to `board.jsonl`, wakes nobody (except dormant monitor auto-resume or debounced narrator) | Final coordinator `[done] <summary>` or silent log notes |

**Why `@name` is a doorbell, not a CC:** Every `@mention` injects a message into a parked Claude Code session and triggers an LLM turn. Keep peer pipelines (`author <-> verifier`) peer-to-peer; only tag `@coordinator` for final `[done]` handoff, blockers/decisions, or when no next peer exists.

## 3. Multi-Channel Isolation
Use channels when a swarm grows beyond ~8 workers or splits into 2+ independent work areas:
- **Everyone sees `main`.** `coordinator`, `monitor*`, and `narrator*` have wildcard visibility (`["*"]`). Ordinary workers see `main` plus their subscribed channels.
- **Keep `main` quiet.** Area discussions, briefs, and handoffs belong in the area channel (`#parser`, `#ui`); `main` carries only cross-area decisions and final `[done]` results.
- **Default posting channel:** A worker's brief is posted in its first subscribed channel, and `swarmctl.py post` defaults to that channel unless `--channel` is passed.
- **Subscription visibility:** `channel subscribe` only grants visibility from that control message `#seq` onward (control messages do not count toward unread metrics). Tell newly subscribed workers to run `swarmctl.py read --as <name> --channel <ch> --since 0` if they need older history.
- **Helper inheritance:** Helpers added via `swarmctl.py add --as <worker> --role helper` automatically inherit their parent worker's channels unless overridden.
- **Permissions:** Coordinator can manage any channel/member; workers can subscribe/unsubscribe only themselves and helpers they added.
- **Archiving:** Archive completed area channels (`swarmctl.py channel archive --channel <ch>`) — no new posts allowed, history remains readable.

## 4. Live State Machine (Herdr OSC 7501 Ground Truth)
`swarmctl.py status` joins `members.json` with live `hc ls --all --json` (Claude Code natively emits OSC 7501 status sequences):

| Swarm State | `members.json` + `hc` Condition | Coordinator Action |
|---|---|---|
| `working` | `hc.state == "live"` and `hc.status == "working"` | Normal execution; do not interrupt unless looping |
| `waiting` | `hc.state == "live"` and `hc.status` in `{"idle", "done", null}` | Parked at zero cost; hand work via `@name` |
| `blocked` | `hc.state == "live"` and `hc.status == "blocked"` (`permission` / `question` / `auth`) | **Never** call `hc send --force`. Run `hc read <term>`, ask the user or direct them to Peek (`terminal.peek`) / attach (`hc attach <term>`) |
| `error` | `hc.state == "live"` and `hc.status == "error"` | Run `hc read <term>` to diagnose (e.g., rate limit / API error), then retry via `hc send` or replace |
| `stopped` | `members.state == "active"` but `hc.state` in `{"finished", "missing"}` | Terminal exited or core restarted; inspect with `hc ls --all` / `hc read`, or spawn replacement `<name>-2` |
| `killed` | `members.state == "killed"` | Permanently retired; worktree cleaned if requested |

## 5. Recovery Procedures

### Launch Readiness (`first_message.sent == false`)
Template launches wait up to 60s for Claude Code readiness. If `first_message.sent` is `false`:
1. Run `hc read <terminal_name>` to see what blocked startup (e.g., Claude Code workspace trust prompt).
2. Resolve the prompt safely (confirm with the user for trust/permission dialogs, or `hc attach <terminal_name>`).
3. Only after verifying the brief did not arrive, send it via `hc send <terminal_name> "<brief>"`.

### Blocked on Permission / Rate Limit / Quota
- **Permission dialog (`blocked`):** `swarmctl.py post` skips `blocked` targets and reports `skipped_blocked`. Ask the user to approve in Herdr (click the member in `Swarm Board` → Peek, or run `hc attach <term>`).
- **Rate limit / error (`error`):** Inspect `hc read <term>`. Unlike native Antigravity model hot-swapping, switching a Claude Code session's model happens interactively inside that session (`/model <name>`) or by spawning a replacement member `<name>-2` with a custom template if the user requests a different model. Never switch models silently without telling the user.

### Core or Machine Restart
If `herdr-core` restarted or terminals were lost:
1. Run `$SWARMCTL status --dir "$SWARM_DIR" --json` to see which terminals survived (`live`) vs exited (`stopped`).
2. Wake `monitor` with `@monitor resume` so it checks and restarts its background ticker (`swarmctl.py monitor-start`).
3. For any `stopped` worker with unfinished work, spawn a replacement (`<name>-2`) pointing to the previous worktree/branch and relevant `#seq` posts.

## 6. Git Worktree Isolation & Landing
- When `--workspace worktree` is passed to `swarmctl.py add`, a dedicated branch `swarm/<short-id>/<member>` is checked out under `<worktrees.directory>/<repo>/<branch-slug>` (reading `worktrees.directory` from `~/.config/herdr-app/settings.json`, defaulting to `~/.herdr/worktrees`).
- Authors commit all work on their worktree branch before handing off to `@verifier`.
- Verifiers stay on `--workspace inherit` and inspect author commits/worktrees read-only (e.g., `git diff HEAD...swarm/<id>/<member>`, running tests in the author's worktree path without editing files).
- Before killing a `worktree` author:
  1. **Trunk-branch merge requires explicit human authorization:** After `@verifier` signs off on `swarm/<short-id>/<member>`, Coordinator must present the verified branches, commits, and test evidence to the user and obtain explicit approval before merging/cherry-picking into a trunk branch (`main`/`master`/`release*`) or pushing to remote.
  2. Run `$SWARMCTL kill --dir "$SWARM_DIR" --name <member>` (refuses if uncommitted changes or unmerged commits remain unless `--force` or `--keep-worktree` is passed; use `--keep-worktree` if the user defers merging).
  3. Check `orphaned_helpers` in the JSON output and kill any leftover helpers (or pass `--cascade`).

## 7. Mandatory Human Authorization Gate
Every role in `herdr-swarm` must stop and obtain explicit human authorization before executing any of these high-risk actions:
1. **Production changes** (deployments, live service restarts/rollouts, production config/flag/data mutations).
2. **Irreversible DB / IaC operations** (`DROP`/`TRUNCATE`/destructive migrations, `terraform apply`/`destroy`, destructive cluster/cloud IaC changes).
3. **Trunk branch merges** (merging, cherry-picking, rebasing, or pushing into `main`, `master`, `release*`, etc.).
4. **Secrets & IAM changes** (secrets, credentials, tokens, certificates, SSH/API keys, IAM roles/policies/permissions).
5. **Non-allowlisted commands & external network writes** (destructive or non-allowlisted shell commands, `git push`, external API writes, package/release publishing, remote PR/issue/webhook mutations).

**Board Escalation Protocol:**
- Workers and verifiers post `@coordinator [approval-needed] <action> | target=<...> | impact=<...> | rollback=<...>` and park idle (`waiting`). Helpers post the same format to `@<ADDED_BY>`, who escalates to `@coordinator`.
- Coordinator must never self-approve on the user's behalf: pause, summarize the exact operation, scope, risk, and verification evidence for the user, and proceed only after explicit user confirmation.
