# Overview Modes, `plan.json`, `view.json`, and UI Feedback Loop

`herdr-swarm` supports two mutually exclusive Overview modes, mirroring the official `swarm_pane` and `swarm_narrator` architecture.

## Mode A: Built-in Pane Mode (`--overview-mode pane`, Default)

Use this mode by default. The Herdr `swarm-board` Mod builds the Overview directly from `plan.json`, `board.jsonl`, `members.json`, and live `herdr` terminal states — no always-on narrator tokens needed. **Do not add a `narrator` in this mode unless the user asks for one by name.**

### 1. Write `plan.json` via `swarmctl.py plan-set`
Write right after adding the initial workers; rewrite only when adding workers, changing work assignments, or updating the goal. Never put transient statuses, blockers, or asks in `plan.json` (those come live from the board and `hc`).

```json
{
  "goal": {
    "title": "Fix split pane layout glitches",
    "line": "Audit states, fix cards, then verify light and dark themes."
  },
  "tasks": {
    "auditor": "Audit split panes across states",
    "fixer": "Unify split pane card headers",
    "verifier": "Verify diffs and theme screenshots"
  },
  "threads": [
    {
      "id": "t-split",
      "title": "Split pane cards",
      "goal": "Panes share one card with clean headers.",
      "tasks": ["auditor", "fixer", "verifier"]
    }
  ]
}
```

Constraints:
- `goal.title`: 4 to 8 words; `goal.line`: at most 12 words.
- `tasks`: maps each worker name to a few-word description.
- `threads`: 1 to 6 groups organized by **deliverable outcome** (never by agent), covering every active worker.

### 2. Screenshots for Progress Timeline (UI Work Only)
When the task produces visual/UI changes, instruct authors in their brief to save full-window screenshots (same screen, same size, same theme; no crops or diff collages) and flag each step on its own line in their board post:

```text
Screenshot: /absolute/path/to/shot.png | what changed, at most 10 words
```

- `swarmctl.py` automatically extracts `Screenshot:` lines from worker/verifier posts (ignoring `coordinator`, `monitor*`, and `narrator*`).
- Skip screenshots completely for backend, infra, data, or docs tasks.

---

## Mode B: Narrator Mode (`--overview-mode narrator`, Opt-In)

When the user explicitly asks for a synthesized narrative Overview or custom HTML view, initialize with `--overview-mode narrator` and add a `narrator` member (`--role narrator`, template `swarm-narrator`) in Turn 1:

```sh
$SWARMCTL add --dir "$SWARM_DIR" --name narrator --role narrator --workspace inherit \
  --brief "You are this swarm's read-only narrator. Never call swarmctl post. Synthesize SWARM_DIR/view.json and prefs.md from the board."
```

### Strict Rules for Coordinator with Narrator
- Never brief it with task work, never assign it code/research, and never kill it unless the user asks.
- If a killed narrator is re-requested, spawn `narrator-2` (then `-3`, …). Addressing `@narrator user feedback: ...` still routes to `narrator-2` via prefix matching.
- **UI feedback relay:** When the user comments on the Overview UI (e.g., "group by feature", "hide done items", "the overview looks broken"), relay ONLY the UI feedback portion in one short post, verbatim, **stripping `@` from any member names inside the quoted words**:
  - Single-swarm preference:
    `$SWARMCTL post --dir "$SWARM_DIR" --as coordinator "@narrator user feedback: <verbatim user words>"`
  - Default across all future swarms:
    `$SWARMCTL post --dir "$SWARM_DIR" --as coordinator "@narrator user feedback (default): <verbatim user words>"`

### `view.json` Schema (Enforced by `swarmctl.py view-set`)
Maximum size: **64 KB** (written atomically via `swarmctl.py view-set --dir "$SWARM_DIR" --file <tmp>`).

```json
{
  "version": 1,
  "as_of_seq": 31,
  "updated_at": "2026-11-29T04:20:00Z",
  "headline": "Drafting API refactor; parser done, tests under review.",
  "phase": {"label": "Review", "index": 3, "total": 4},
  "goal": {"title": "Refactor parser and API layer", "line": "Parser merged; API handler under verification."},
  "running_summary": "Verifier is running integration tests on API worktree.",
  "threads": [
    {
      "id": "t-api",
      "title": "API handler",
      "goal": "Preserve backwards-compatible response payloads.",
      "now": "Running integration test suite",
      "workstreams": ["ws-api"],
      "attention": ["att-timeout"]
    }
  ],
  "workstreams": [
    {
      "id": "ws-api",
      "title": "API route migration",
      "owners": ["api", "verifier"],
      "state": "review",
      "progress": {"done": 4, "total": 5},
      "note": "Channel #api; waiting on verifier sign-off",
      "short": {"title": "API route migration", "line": "4 of 5 endpoints verified"},
      "refs": [{"seq": 28}]
    }
  ],
  "attention": [
    {
      "id": "att-timeout",
      "kind": "review",
      "severity": "med",
      "title": "Confirm default timeout increase to 30s",
      "why": "api and verifier differ on retry budget",
      "short": {"title": "Confirm 30s timeout?", "line": "api proposes 30s vs existing 10s default"},
      "refs": [{"seq": 29}, {"member": "api"}],
      "actions": [{"type": "board_post", "target": 29, "label": "Jump to #29"}]
    }
  ],
  "milestones": [{"id": "m-14", "text": "Parser unit tests green", "refs": [{"seq": 14}]}],
  "risks": [{"id": "r-22", "text": "Legacy webhook clients may timeout early", "refs": [{"seq": 22}]}],
  "now": {"coordinator": "Waiting on verifier", "api": "Standing by", "verifier": "Running tests"},
  "feedback_ack": {"through_seq": 31, "text": "Grouped workstreams by outcome thread."}
}
```

Validation rules:
- `workstreams[].state` ∈ `{queued, active, blocked, review, done, failed}`
- `attention[].kind` ∈ `{decision, failure, review, stuck, quota, error, fyi}` (ranked in that priority order)
- `attention[].severity` ∈ `{high, med, low}`
- Every item `id` matches `^[a-z0-9-]{1,40}$` and cites `>=1` ref (`{seq}` or `{member}`).
- Worker `decision` / `review` / `quota` items represent waiting on `@coordinator`; only `coordinator` asks or `blocked` terminals requiring human approval represent "Needs you".
- Optional `reel.frames`: 2–24 oldest-first full-window UI screenshots (`{path, seq, caption}`) for visual tasks only.
- Optional `view.html`: <=48 KB, written ONLY if the user explicitly requests a custom page.
