# Stall Monitor Rules, Throttling, and Dormancy

The `monitor` member (`swarm-monitor` template) prevents silent global deadlocks where every member — including Coordinator — is parked idle while work remains unfinished.

## 1. Strict Boundaries
- Never writes code, runs builds/tests, reviews diffs, or replies to the user.
- Posts **at most one short message** per stall cycle, addressing **exactly one** member who can unblock the swarm (`@member [stall] ...`).
- Never uses `@all`, never writes `@` before a second member name, never posts to `narrator`, and never replies to replies.
- Always cites exact `#seq` numbers and timestamps.

## 2. Background Ticker Lifecycle
Instead of wasting LLM turns polling, Monitor delegates its 3-minute schedule to a tiny zero-token Python ticker process managed by `hc`:
- Start / ensure ticker (idempotent — never spawns two tickers):
  ```sh
  $SWARMCTL monitor-start --dir "$SWARM_DIR" --as monitor --interval 180
  ```
- Stop ticker when going dormant:
  ```sh
  $SWARMCTL monitor-stop --dir "$SWARM_DIR"
  ```
- The ticker runs as a child terminal of `monitor` with `--no-notify --rm`, labeled `swarm.role=monitor-tick`. It exits automatically if `meta.status == "done"` or `monitor` finishes.

## 3. Global Stall Definition & 5+1 Diagnostic Categories
A swarm is stalled ONLY when **zero** live members (other than `monitor`) have `state == "working"` and the swarm is not finished. If anyone is `working` (e.g., running a long test suite), it is **not** a stall.

`swarmctl.py diagnose --dir "$SWARM_DIR"` evaluates these root causes in priority order:

| Priority | Category | Detection Condition | Actionable Alert |
|---|---|---|---|
| 0 | **Blocked / Error terminal** | A live terminal reports OSC 7501 `blocked` (permission/question/auth) or `error` | `@coordinator [stall] <member> is blocked/error ... inspect with hc read <term>` |
| 1 | **Unanswered `@mention`** | A waiting member was mentioned after its `last_post_seq` (or never posted) and has not posted since | **First tick:** ping `@<member> [stall] #<seq> is for you.` **Next cycle if still unanswered:** escalate to `@coordinator` (may need recovery/restart) |
| 2 | **Result addressed to nobody** | Non-monitor posts after Coordinator's `last_read_seq` (including in area channels) lack `@coordinator` | `@coordinator [stall] #<seq> ... were not addressed to coordinator; waiting since <ts>` |
| 3 | **Coordinator unread** | Coordinator is idle/waiting with unread board messages | `@coordinator [stall] coordinator has unread board posts (#seq...)` |
| 4 | **Channel / mutual deadlock** | All subscribers in a non-archived area channel are waiting past Coordinator's `last_read_seq` | `@coordinator [stall] channel #<ch> (<members>) is stalled at #<seq>` |
| 5 | **All idle** | Everyone waiting with unfinished work and none of the above match | `@coordinator [stall] everyone is waiting at head #<seq>: <member last #seqs>` |

## 4. Anti-Spam Throttling
`monitor_state.json` persists tick counters and alert signatures across compactions:
- **Never alert twice in a row** for the same unchanged stall signature.
- Wait at least **3 ticks (~10 minutes)** before repeating an alert for the same unchanged stall.
- Stop alerting after **3 unanswered alerts** for the same stall.
- Any board head movement or member state transition resets the cooldown immediately.

## 5. Dormancy & Automatic Resume
Monitor stops its ticker (`swarmctl.py monitor-stop`, marking `dormant: true` in `monitor_state.json`) when any of these holds:
1. Coordinator posted `[done] ...` (un-mentioned completion line).
2. Only `monitor` and `narrator` (plus Coordinator with no active workers) remain alive.
3. Zero members are `working`, neither board head nor member states changed for **5 consecutive ticks (~15 minutes)**, and Monitor is not mid-way through alerting (0 or >=3 alerts sent).

**Resuming from Dormancy or Core Restart:**
- While dormant, `swarmctl.py post` automatically wakes `monitor` on the next non-`[done]` post.
- After a core restart, Coordinator posts `@monitor resume`.
- On any wakeup, Monitor runs `swarmctl.py monitor-start` (idempotently restoring its 3-minute ticker) and handles the wake as a normal tick.
