#!/usr/bin/env python3
"""Comprehensive end-to-end tests for herdr-swarm's swarmctl.py engine.

Uses a lightweight fake `hc` shim and temporary git repos so tests verify real
worktrees, board locking, channel isolation, @mention / @#channel / @prefix
wakeup doorbells, blocked-terminal protection, narrator restrictions, plan/view
validation, 5-category stall diagnosis, anti-spam throttling, and dormancy/resume.
"""

from __future__ import annotations

import json
import os
import pathlib
import stat
import subprocess
import sys
import tempfile
import unittest

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
SWARMCTL = SCRIPT_DIR / "swarmctl.py"


FAKE_HC_SOURCE = r'''#!/usr/bin/env python3
import json
import os
import pathlib
import sys

state_file = pathlib.Path(os.environ["FAKE_HC_STATE"])
log_file = pathlib.Path(os.environ["FAKE_HC_LOG"])

def load_state():
    if not state_file.exists():
        return {"next_id": 1, "terminals": {}}
    return json.loads(state_file.read_text(encoding="utf-8"))

def save_state(st):
    state_file.write_text(json.dumps(st, indent=2), encoding="utf-8")

def log_call(argv):
    with open(log_file, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(argv) + "\n")

args = sys.argv[1:]
log_call(args)
cmd = args[0] if args else ""
st = load_state()

if cmd == "ls":
    omit_labels = os.environ.get("FAKE_HC_LS_OMIT_LABELS") == "1"
    items = []
    for t in st["terminals"].values():
        if omit_labels:
            t = {k: v for k, v in t.items() if k != "labels"}
        items.append(t)
    print(json.dumps(items))
    sys.exit(0)

if cmd == "get":
    target = args[1]
    for addr, term in st["terminals"].items():
        if addr == target or term.get("name") == target:
            print(json.dumps(term))
            sys.exit(0)
    print(json.dumps({"error": {"kind": "not_found", "message": target}}), file=sys.stderr)
    sys.exit(3)

if cmd == "read":
    print(os.environ.get("FAKE_HC_SCREEN", "› Ask Codex to do anything"))
    sys.exit(0)

if cmd == "run":
    name = None
    cwd = os.getcwd()
    labels = {}
    i = 1
    while i < len(args):
        a = args[i]
        if a == "--name":
            name = args[i + 1]; i += 2
        elif a == "--cwd":
            cwd = args[i + 1]; i += 2
        elif a == "--label":
            k, v = args[i + 1].split("=", 1)
            labels[k] = v; i += 2
        elif a in {"--parent", "--on", "--timeout"}:
            i += 2
        elif a in {"--bg", "--json", "--no-notify", "--rm", "--keep", "--no-parent", "--outlive-parent"}:
            i += 1
        elif a == "--":
            i += 1; break
        else:
            break
    addr = f"t{st['next_id']}"
    st["next_id"] += 1
    not_started = os.environ.get("FAKE_HC_FIRST_NOT_STARTED") == "1"
    term = {
        "address": addr,
        "name": name or addr,
        "state": "live",
        "status": {"state": "idle"},
        "turn": 0 if not_started else 1,
        "cwd": cwd,
        "labels": labels,
        "first_message": {"sent": True, "started": not not_started, "turn": 0 if not_started else 1},
    }
    st["terminals"][addr] = term
    save_state(st)
    print(json.dumps(term))
    sys.exit(0)

if cmd == "send":
    target = args[1]
    print(json.dumps({"turn": 2, "started": True, "status": "idle", "target": target}))
    sys.exit(0)

if cmd == "kill":
    target = args[1]
    for addr, term in st["terminals"].items():
        if addr == target or term.get("name") == target:
            term["state"] = "finished"
            term["status"] = None
    save_state(st)
    print(json.dumps({"ok": True}))
    sys.exit(0)

if cmd == "rm":
    target = args[1]
    to_del = [a for a, t in st["terminals"].items() if a == target or t.get("name") == target]
    for a in to_del:
        del st["terminals"][a]
    save_state(st)
    print(json.dumps({"ok": True}))
    sys.exit(0)

print(json.dumps({"ok": True}))
'''


class SwarmCtlTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.swarm_home = self.root / "swarm-home"
        self.repo = self.root / "demo-repo"
        self.repo.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=self.repo, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=self.repo, check=True)
        subprocess.run(["git", "config", "user.name", "Test User"], cwd=self.repo, check=True)
        (self.repo / "README.md").write_text("# Demo\n", encoding="utf-8")
        subprocess.run(["git", "add", "README.md"], cwd=self.repo, check=True)
        subprocess.run(["git", "commit", "-q", "-m", "initial"], cwd=self.repo, check=True)

        self.fake_hc = self.root / "fake-hc"
        self.fake_hc.write_text(FAKE_HC_SOURCE, encoding="utf-8")
        self.fake_hc.chmod(self.fake_hc.stat().st_mode | stat.S_IEXEC)
        self.hc_state = self.root / "hc-state.json"
        self.hc_log = self.root / "hc-log.jsonl"

        self.env = os.environ.copy()
        self.env["HERDR_SWARM_HOME"] = str(self.swarm_home)
        self.env["HERDR_SWARM_WORKTREE_ROOT"] = str(self.root / "worktrees")
        self.env["HERDR_SWARM_HC_BIN"] = str(self.fake_hc)
        self.env["FAKE_HC_STATE"] = str(self.hc_state)
        self.env["FAKE_HC_LOG"] = str(self.hc_log)
        self.env["HC_TERMINAL_ID"] = "t0"

        # Seed coordinator terminal t0 in fake hc state
        self.hc_state.write_text(
            json.dumps(
                {
                    "next_id": 1,
                    "terminals": {
                        "t0": {
                            "address": "t0",
                            "name": "coord",
                            "state": "live",
                            "status": {"state": "idle"},
                            "turn": 1,
                            "cwd": str(self.repo),
                            "labels": {},
                        }
                    },
                }
            ),
            encoding="utf-8",
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def run_ctl(self, *args: str, expect_ok: bool = True) -> subprocess.CompletedProcess[str]:
        proc = subprocess.run(
            [sys.executable, str(SWARMCTL), *args],
            env=self.env,
            text=True,
            capture_output=True,
        )
        if expect_ok and proc.returncode != 0:
            self.fail(f"swarmctl {' '.join(args)} failed:\nSTDOUT: {proc.stdout}\nSTDERR: {proc.stderr}")
        if not expect_ok and proc.returncode == 0:
            self.fail(f"Expected failure for swarmctl {' '.join(args)}, but succeeded:\n{proc.stdout}")
        return proc

    def set_hc_status(self, addr_or_name: str, status_word: str | None, *, state: str = "live", kind: str | None = None) -> None:
        st = json.loads(self.hc_state.read_text(encoding="utf-8"))
        for term in st["terminals"].values():
            if term["address"] == addr_or_name or term["name"] == addr_or_name:
                term["state"] = state
                term["status"] = {"state": status_word, "kind": kind} if status_word else None
        self.hc_state.write_text(json.dumps(st), encoding="utf-8")

    def hc_sends(self) -> list[list[str]]:
        if not self.hc_log.exists():
            return []
        lines = [json.loads(l) for l in self.hc_log.read_text(encoding="utf-8").splitlines() if l.strip()]
        return [a for a in lines if a and a[0] == "send"]

    def test_full_lifecycle_channels_mentions_worktrees_and_guards(self) -> None:
        # 1. Init swarm
        init = json.loads(self.run_ctl("init", "--title", "Parser rewrite", "--repo", str(self.repo)).stdout)
        sdir = init["swarm_dir"]
        self.assertTrue((pathlib.Path(sdir) / "meta.json").exists())
        self.assertTrue((self.swarm_home / "latest.json").exists())

        # 2. Channels: reject reserved names, create valid area channel
        self.run_ctl("channel", "--dir", sdir, "create", "--channel", "main", expect_ok=False)
        self.run_ctl("channel", "--dir", sdir, "create", "--channel", "parser", "--topic", "Lexer & parser")

        # 3. Spawn author in git worktree, verifier in inherit, sharded researchers, monitor, narrator
        author_res = json.loads(
            self.run_ctl(
                "add", "--dir", sdir, "--name", "parser", "--role", "worker",
                "--workspace", "worktree", "--channels", "parser",
                "--brief", "Own src/parser. Commit on branch then @verifier.",
            ).stdout
        )["added"][0]
        self.assertTrue(pathlib.Path(author_res["cwd"]).exists())
        self.assertTrue(author_res["branch"].startswith("swarm/"))

        ver_res = json.loads(
            self.run_ctl(
                "add", "--dir", sdir, "--name", "verifier", "--role", "verifier",
                "--channels", "parser",
                "--brief", "Read-only verify parser changes.",
            ).stdout
        )["added"][0]
        self.assertEqual(ver_res["cwd"], str(self.repo.resolve()))

        # Read-only verifier cannot use worktree
        self.run_ctl(
            "add", "--dir", sdir, "--name", "badver", "--role", "verifier",
            "--workspace", "worktree", "--brief", "nope", expect_ok=False,
        )

        # Sharded pool
        shard_res = json.loads(
            self.run_ctl(
                "add", "--dir", sdir, "--name", "researcher", "--role", "worker",
                "--task", "Check API A", "--task", "Check API B",
                "--brief", "Investigate assigned slice.",
            ).stdout
        )["added"]
        self.assertEqual([x["member"] for x in shard_res], ["researcher-1", "researcher-2"])

        # Narrator cannot post
        self.run_ctl("add", "--dir", sdir, "--name", "narrator", "--role", "narrator", "--brief", "Maintain view.json")
        self.run_ctl("post", "--dir", sdir, "--as", "narrator", "illegal post", expect_ok=False)

        # Monitor added
        self.run_ctl("add", "--dir", sdir, "--name", "monitor", "--role", "monitor", "--brief", "Watch stalls")

        # 4. Prefix @researcher wakes BOTH researcher-1 and researcher-2!
        p_shard = json.loads(
            self.run_ctl("post", "--dir", sdir, "--as", "coordinator", "@researcher summarize findings").stdout
        )
        woken_names = {w["member"] for w in p_shard["wake"]["woken"]}
        self.assertIn("researcher-1", woken_names)
        self.assertIn("researcher-2", woken_names)

        # 5. @#parser wakes parser & verifier; @#main is rejected
        p_ch = json.loads(
            self.run_ctl("post", "--dir", sdir, "--as", "coordinator", "--channel", "main", "@#parser @#main status?").stdout
        )
        self.assertEqual(p_ch["mentions"]["channels"], ["parser"])
        self.assertEqual(p_ch["mentions"]["rejected_channels"], ["main"])
        ch_woken = {w["member"] for w in p_ch["wake"]["woken"]}
        self.assertIn("parser", ch_woken)
        self.assertIn("verifier", ch_woken)

        # 6. Blocked terminal protection: never hc send to blocked terminal!
        self.set_hc_status(ver_res["terminal_addr"], "blocked", kind="permission")
        p_blk = json.loads(
            self.run_ctl(
                "post", "--dir", sdir, "--as", "parser",
                "@verifier check commit\nScreenshot: /tmp/demo.png | Fixed header spacing",
            ).stdout
        )
        self.assertEqual(p_blk["wake"]["skipped_blocked"][0]["member"], "verifier")
        # Restore verifier to idle
        self.set_hc_status(ver_res["terminal_addr"], "idle")

        # 7. Uncommitted / unmerged worktree guard on kill
        wt_path = pathlib.Path(author_res["cwd"])
        (wt_path / "parser.py").write_text("print('fixed')\n", encoding="utf-8")
        # Refuses when uncommitted
        self.run_ctl("kill", "--dir", sdir, "--name", "parser", expect_ok=False)
        subprocess.run(["git", "add", "parser.py"], cwd=wt_path, check=True)
        subprocess.run(["git", "commit", "-q", "-m", "fix parser"], cwd=wt_path, check=True)
        # Still refuses when unmerged
        self.run_ctl("kill", "--dir", sdir, "--name", "parser", expect_ok=False)
        # Merge into main repo
        subprocess.run(["git", "merge", "-q", "--no-edit", author_res["branch"]], cwd=self.repo, check=True)
        # Now kill succeeds and removes worktree cleanly!
        kill_res = json.loads(self.run_ctl("kill", "--dir", sdir, "--name", "parser").stdout)
        self.assertTrue(kill_res["killed"][0]["worktree_removed"])
        self.assertFalse(wt_path.exists())
        # Killed name cannot be reused
        self.run_ctl("add", "--dir", sdir, "--name", "parser", "--brief", "reuse", expect_ok=False)

        # 8. plan.json & view.json validation
        plan = {
            "goal": {"title": "Rewrite parser cleanly", "line": "Fix parser cases and verify."},
            "tasks": {"verifier": "Verify parser"},
            "threads": [{"id": "t-parser", "title": "Parser", "goal": "Tests pass", "tasks": ["verifier"]}],
        }
        self.run_ctl("plan-set", "--dir", sdir, "--json", json.dumps(plan))
        self.assertTrue((pathlib.Path(sdir) / "plan.json").exists())

        good_view = {
            "as_of_seq": p_blk["seq"],
            "headline": "Parser fix merged; verifying final checks.",
            "workstreams": [
                {"id": "ws-parser", "title": "Parser", "owners": ["verifier"], "state": "review", "refs": [{"seq": p_blk["seq"]}]}
            ],
            "attention": [
                {"id": "att-1", "kind": "review", "severity": "med", "title": "Check diff", "refs": [{"member": "verifier"}]}
            ],
        }
        self.run_ctl("view-set", "--dir", sdir, "--json", json.dumps(good_view))
        bad_view = {"workstreams": [{"id": "BAD ID!", "state": "bogus", "refs": []}]}
        self.run_ctl("view-set", "--dir", sdir, "--json", json.dumps(bad_view), expect_ok=False)

    def test_monitor_stall_diagnosis_throttling_and_dormancy(self) -> None:
        init = json.loads(self.run_ctl("init", "--title", "Stall test", "--repo", str(self.repo)).stdout)
        sdir = init["swarm_dir"]

        w = json.loads(
            self.run_ctl("add", "--dir", sdir, "--name", "worker-a", "--role", "worker", "--brief", "Do work").stdout
        )["added"][0]
        self.run_ctl("add", "--dir", sdir, "--name", "monitor", "--role", "monitor", "--brief", "Watch stalls")

        # While worker-a is working -> NOT stalled
        self.set_hc_status(w["terminal_addr"], "working")
        d1 = json.loads(self.run_ctl("diagnose", "--dir", sdir).stdout)
        self.assertEqual(d1["verdict"], "active")
        self.assertFalse(d1["should_post"])

        # Worker stops working without posting -> unanswered @mention from brief!
        self.set_hc_status(w["terminal_addr"], "idle")
        d2 = json.loads(self.run_ctl("diagnose", "--dir", sdir).stdout)
        self.assertEqual(d2["verdict"], "stalled")
        self.assertTrue(d2["should_post"])
        self.assertEqual(d2["finding"]["category"], "unanswered_mention")
        self.assertEqual(d2["finding"]["target"], "worker-a")

        # Next tick with same unchanged stall -> escalates to @coordinator!
        d3 = json.loads(self.run_ctl("diagnose", "--dir", sdir).stdout)
        self.assertEqual(d3["verdict"], "stalled")
        self.assertTrue(d3["should_post"])
        self.assertEqual(d3["finding"]["category"], "unanswered_mention_escalated")
        self.assertEqual(d3["finding"]["target"], "coordinator")

        # Immediate next tick -> throttled (cooldown 1 of 3 ticks)
        d4 = json.loads(self.run_ctl("diagnose", "--dir", sdir).stdout)
        self.assertFalse(d4["should_post"])
        self.assertIn("cooldown", d4["throttle_reason"])

        # Coordinator posts un-mentioned [done] -> monitor goes dormant
        self.run_ctl("post", "--dir", sdir, "--as", "coordinator", "[done] All finished.")
        d5 = json.loads(self.run_ctl("diagnose", "--dir", sdir).stdout)
        self.assertEqual(d5["verdict"], "dormant")
        self.assertTrue(d5["go_dormant"])

        # Stop monitor ticker sets dormant=True; a later non-[done] post auto-wakes monitor!
        self.run_ctl("monitor-stop", "--dir", sdir)
        p_wake = json.loads(self.run_ctl("post", "--dir", sdir, "--as", "worker-a", "Found follow-up issue").stdout)
        woken_names = {x["member"] for x in p_wake["wake"]["woken"]}
        self.assertIn("monitor", woken_names)

    def test_helpers_channel_visibility_and_orphan_cleanup(self) -> None:
        init = json.loads(self.run_ctl("init", "--title", "Helper & Channel Test", "--repo", str(self.repo)).stdout)
        sdir = init["swarm_dir"]

        self.run_ctl("channel", "--dir", sdir, "create", "--channel", "ui", "--topic", "UI work")
        self.run_ctl("channel", "--dir", sdir, "create", "--channel", "api", "--topic", "API work")

        # Worker A in #ui, Worker B in #api
        self.run_ctl("add", "--dir", sdir, "--name", "ui-dev", "--role", "worker", "--channels", "ui", "--brief", "Build UI")
        self.run_ctl("add", "--dir", sdir, "--name", "api-dev", "--role", "worker", "--channels", "api", "--brief", "Build API")

        # Post in #ui before api-dev subscribes
        p_old = json.loads(self.run_ctl("post", "--dir", sdir, "--as", "ui-dev", "Internal UI detail before subscribe").stdout)

        # Worker A spawns a helper -> helper inherits #ui channel automatically
        h = json.loads(
            self.run_ctl("add", "--dir", sdir, "--as", "ui-dev", "--name", "ui-helper", "--role", "helper", "--brief", "Check CSS").stdout
        )["added"][0]
        self.assertEqual(h["template"], "swarm-helper")
        st = json.loads(self.run_ctl("status", "--dir", sdir, "--json").stdout)
        self.assertIn("ui", st["members"]["ui-helper"]["channels"])

        # api-dev cannot kill ui-dev's helper
        self.run_ctl("kill", "--dir", sdir, "--as", "api-dev", "--name", "ui-helper", expect_ok=False)

        # Subscribe api-dev to #ui -> only sees messages from subscribe seq onward unless --channel ui is passed
        self.run_ctl("channel", "--dir", sdir, "subscribe", "--channel", "ui", "--member", "api-dev")
        p_new = json.loads(self.run_ctl("post", "--dir", sdir, "--as", "ui-dev", "New UI detail after subscribe").stdout)
        read_default = json.loads(self.run_ctl("read", "--dir", sdir, "--as", "api-dev", "--since", "0", "--json").stdout)
        seen_seqs = {m["seq"] for m in read_default["messages"]}
        self.assertNotIn(p_old["seq"], seen_seqs)
        self.assertIn(p_new["seq"], seen_seqs)

        # Explicit --channel ui fetches full channel history including pre-subscribe post
        read_hist = json.loads(self.run_ctl("read", "--dir", sdir, "--as", "api-dev", "--channel", "ui", "--since", "0", "--json").stdout)
        hist_seqs = {m["seq"] for m in read_hist["messages"]}
        self.assertIn(p_old["seq"], hist_seqs)

        # Killing ui-dev without --cascade leaves ui-helper alive and reports orphaned_helpers
        k1 = json.loads(self.run_ctl("kill", "--dir", sdir, "--name", "ui-dev").stdout)["killed"][0]
        self.assertEqual(k1["orphaned_helpers"], ["ui-helper"])
        st2 = json.loads(self.run_ctl("status", "--dir", sdir, "--json").stdout)
        self.assertNotEqual(st2["members"]["ui-helper"]["state"], "killed")

        # Archiving #ui rejects future posts
        self.run_ctl("channel", "--dir", sdir, "archive", "--channel", "ui")
        self.run_ctl("post", "--dir", sdir, "--as", "ui-helper", "--channel", "ui", "after archive", expect_ok=False)

    def test_blocked_unaddressed_channel_stall_and_narrator_replacement(self) -> None:
        init = json.loads(self.run_ctl("init", "--title", "Advanced Stall Test", "--repo", str(self.repo)).stdout)
        sdir = init["swarm_dir"]

        self.run_ctl("channel", "--dir", sdir, "create", "--channel", "backend", "--topic", "Backend")
        w = json.loads(
            self.run_ctl("add", "--dir", sdir, "--name", "be", "--role", "worker", "--channels", "backend", "--brief", "Do backend").stdout
        )["added"][0]
        self.run_ctl("add", "--dir", sdir, "--name", "monitor", "--role", "monitor", "--brief", "Watch")
        self.run_ctl("add", "--dir", sdir, "--name", "narrator", "--role", "narrator", "--brief", "Narrate")

        # Kill narrator and replace with narrator-2 -> @narrator feedback still routes to narrator-2!
        self.run_ctl("kill", "--dir", sdir, "--name", "narrator")
        self.run_ctl("add", "--dir", sdir, "--name", "narrator-2", "--role", "narrator", "--brief", "Narrate v2")
        fb = json.loads(
            self.run_ctl("post", "--dir", sdir, "--as", "coordinator", "@narrator user feedback: make threads compact").stdout
        )
        self.assertIn("narrator-2", {x["member"] for x in fb["wake"]["woken"]})

        # Worker posts result in #backend without @coordinator -> unaddressed_result stall!
        self.run_ctl("post", "--dir", sdir, "--as", "be", "Finished backend endpoints, tests pass.")
        d_unaddr = json.loads(self.run_ctl("diagnose", "--dir", sdir).stdout)
        self.assertEqual(d_unaddr["finding"]["category"], "unaddressed_result")
        self.assertEqual(d_unaddr["finding"]["target"], "coordinator")

        # Blocked terminal takes priority in diagnose
        self.set_hc_status(w["terminal_addr"], "blocked", kind="permission")
        d_blk = json.loads(self.run_ctl("diagnose", "--dir", sdir).stdout)
        self.assertEqual(d_blk["finding"]["category"], "blocked_or_error")
        self.assertIn("blocked", d_blk["finding"]["suggested_post"])

    def test_posthoc_cascade_kill_and_strict_view_set(self) -> None:
        init = json.loads(self.run_ctl("init", "--title", "Hardening Regression Test", "--repo", str(self.repo)).stdout)
        sdir = init["swarm_dir"]

        # 1. Parent worker -> helper -> nested helper
        self.run_ctl("add", "--dir", sdir, "--name", "lead", "--role", "worker", "--brief", "Lead piece")
        self.run_ctl("add", "--dir", sdir, "--as", "lead", "--name", "sub-a", "--role", "helper", "--brief", "Sub A")
        self.run_ctl("add", "--dir", sdir, "--as", "sub-a", "--name", "sub-b", "--role", "helper", "--brief", "Sub B")

        # Initial kill without --cascade marks lead killed and reports sub-a as orphaned
        k_first = json.loads(self.run_ctl("kill", "--dir", sdir, "--name", "lead").stdout)["killed"][0]
        self.assertEqual(k_first["orphaned_helpers"], ["sub-a"])

        # Follow-up kill --cascade on ALREADY-KILLED lead still cascades to sub-a and nested sub-b!
        k_posthoc = json.loads(self.run_ctl("kill", "--dir", sdir, "--name", "lead", "--cascade").stdout)["killed"]
        killed_names = {entry["member"] for entry in k_posthoc}
        self.assertIn("sub-a", killed_names)
        self.assertIn("sub-b", killed_names)
        st = json.loads(self.run_ctl("status", "--dir", sdir, "--json").stdout)
        self.assertEqual(st["members"]["sub-a"]["state"], "killed")
        self.assertEqual(st["members"]["sub-b"]["state"], "killed")

        # 2. Strict view-set rejects custom schema-less JSON missing required top-level fields
        custom_incompatible = {
            "schema_version": 1,
            "cards": [{"id": "c1", "status": "done"}],
            "blockers_view": {"items": []},
        }
        proc_bad = self.run_ctl("view-set", "--dir", sdir, "--json", json.dumps(custom_incompatible), expect_ok=False)
        self.assertIn("as_of_seq", proc_bad.stderr)
        self.assertIn("headline", proc_bad.stderr)
        self.assertIn("workstreams", proc_bad.stderr)
        self.assertIn("attention", proc_bad.stderr)

        # Rejects invalid reel (relative path and only 1 frame)
        bad_reel_view = {
            "as_of_seq": 3,
            "headline": "Bad reel test",
            "workstreams": [],
            "attention": [],
            "reel": {"frames": [{"path": "relative/shot.png", "seq": 1, "caption": "bad"}]},
        }
        self.run_ctl("view-set", "--dir", sdir, "--json", json.dumps(bad_reel_view), expect_ok=False)

        # Accepts full canonical view.json with collapsed thread, reel (2 frames), now, feedback_ack
        full_valid_view = {
            "as_of_seq": 3,
            "headline": "UI refactor in progress; sidebar done, topbar blocked.",
            "goal": {"title": "Refactor Herdr topbar and sidebar", "line": "Sidebar verified; topbar awaiting overflow decision."},
            "threads": [
                {"id": "t-topbar", "title": "Topbar", "goal": "Fix narrow overflow", "workstreams": ["ws-top"], "attention": ["att-top"]},
                {"id": "t-sidebar", "title": "Sidebar", "goal": "Collapse done cards", "collapsed": True, "workstreams": ["ws-side"], "attention": []},
            ],
            "workstreams": [
                {"id": "ws-top", "title": "Topbar", "owners": ["lead"], "state": "blocked", "refs": [{"seq": 1}]},
                {"id": "ws-side", "title": "Sidebar", "owners": ["lead"], "state": "done", "refs": [{"seq": 2}]},
            ],
            "attention": [
                {"id": "att-top", "kind": "decision", "severity": "high", "title": "Choose overflow behavior", "refs": [{"seq": 1}]}
            ],
            "now": {"coordinator": "Waiting on user decision", "lead": "Retired"},
            "reel": {
                "frames": [
                    {"path": "/tmp/shot-before.png", "seq": 1, "caption": "Baseline window before refactor"},
                    {"path": "/tmp/shot-after.png", "seq": 2, "caption": "Updated sidebar spacing and contrast"},
                ]
            },
            "feedback_ack": {"through_seq": 3, "text": "Collapsed done threads to bottom."},
        }
        res_ok = json.loads(self.run_ctl("view-set", "--dir", sdir, "--json", json.dumps(full_valid_view)).stdout)
        self.assertTrue(res_ok["ok"])

    def test_monitor_ticker_args_and_labelless_hc_ls(self) -> None:
        self.env["FAKE_HC_LS_OMIT_LABELS"] = "1"
        init = json.loads(self.run_ctl("init", "--title", "Ticker test", "--repo", str(self.repo)).stdout)
        sdir = init["swarm_dir"]
        self.run_ctl("add", "--dir", sdir, "--name", "monitor", "--role", "monitor", "--brief", "Watch")

        # Start ticker -> verify `--json` is before `--` (never appended to `_tick-loop`)
        ms1 = json.loads(self.run_ctl("monitor-start", "--dir", sdir, "--as", "monitor", "--interval", "180").stdout)
        self.assertTrue(ms1["ok"])
        tick_addr = ms1["ticker_terminal"]

        calls = [json.loads(l) for l in self.hc_log.read_text(encoding="utf-8").splitlines() if l.strip()]
        tick_runs = [c for c in calls if c and c[0] == "run" and "_tick-loop" in c]
        self.assertEqual(len(tick_runs), 1)
        sep_idx = tick_runs[0].index("--")
        self.assertIn("--json", tick_runs[0][:sep_idx])
        self.assertNotIn("--json", tick_runs[0][sep_idx + 1:])

        # Second monitor-start is idempotent even when `hc ls` omits labels
        ms2 = json.loads(self.run_ctl("monitor-start", "--dir", sdir, "--as", "monitor", "--interval", "180").stdout)
        self.assertTrue(ms2.get("already_running"))
        self.assertEqual(ms2["ticker_terminal"], tick_addr)

        # monitor-stop finds and stops the ticker even when `hc ls` omits labels
        mstop = json.loads(self.run_ctl("monitor-stop", "--dir", sdir).stdout)
        self.assertEqual(mstop["stopped"], [tick_addr])

    def test_first_message_unstarted_recovery(self) -> None:
        self.env["HERDR_SWARM_RETRY_DELAY_S"] = "0"
        self.env["FAKE_HC_FIRST_NOT_STARTED"] = "1"
        cfg_dir = self.root / "xdg-config"
        tmpl_dir = cfg_dir / "herdr-core" / "templates"
        tmpl_dir.mkdir(parents=True)
        (tmpl_dir / "swarm-verifier.md").write_text(
            "---\nname: swarm-verifier\ncommand: codex --no-daemon --approve-for-me\n---\nTEMPLATE BODY LINE\n",
            encoding="utf-8",
        )
        self.env["XDG_CONFIG_HOME"] = str(cfg_dir)

        init = json.loads(self.run_ctl("init", "--title", "Codex retry test", "--repo", str(self.repo)).stdout)
        sdir = init["swarm_dir"]

        # 1. Blank splash screen -> resends template body + context once
        self.env["FAKE_HC_SCREEN"] = "› Ask Codex to do anything"
        v1 = json.loads(
            self.run_ctl("add", "--dir", sdir, "--name", "verifier", "--role", "verifier", "--brief", "Check diff").stdout
        )["added"][0]
        self.assertTrue(v1["first_message"].get("retried"))
        self.assertTrue(v1["first_message"].get("started"))
        sends = self.hc_sends()
        self.assertEqual(len(sends), 1)
        self.assertIn("TEMPLATE BODY LINE", sends[0][2])
        self.assertIn("[HERDR-SWARM CONTEXT]", sends[0][2])

        # 2. Context already visible on screen -> do NOT duplicate send
        self.env["FAKE_HC_SCREEN"] = "[HERDR-SWARM CONTEXT]\nMEMBER: verifier-2"
        v2 = json.loads(
            self.run_ctl("add", "--dir", sdir, "--name", "verifier-2", "--role", "verifier", "--brief", "Check diff 2").stdout
        )["added"][0]
        self.assertFalse(v2["first_message"].get("retried", False))
        self.assertEqual(len(self.hc_sends()), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
