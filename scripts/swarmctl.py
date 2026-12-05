#!/usr/bin/env python3
"""herdr-swarm board, roster, channel, wakeup doorbell, worktree, and stall engine.

Zero-dependency Python 3 CLI bridging the Antigravity Swarm architecture onto
herdr-core (`hc`), herdr-app, git worktrees, and Claude Code templates.
"""

from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import fcntl
import json
import os
import pathlib
import re
import secrets
import shutil
import subprocess
import sys
import time
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

SCHEMA_VERSION = 1
DEFAULT_SWARM_HOME = pathlib.Path.home() / ".local" / "share" / "herdr-swarm"
HERDR_APP_SETTINGS = pathlib.Path.home() / ".config" / "herdr-app" / "settings.json"
DEFAULT_WORKTREE_ROOT = pathlib.Path.home() / ".herdr" / "worktrees"

MEMBER_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,23}$")
CHANNEL_NAME_RE = re.compile(r"^[a-z][a-z0-9-]{0,23}$")
ITEM_ID_RE = re.compile(r"^[a-z0-9-]{1,40}$")
RESERVED_CHANNELS = {"main", "all", "here"}
MENTION_MEMBER_RE = re.compile(r"(?<![A-Za-z0-9_-])@([A-Za-z0-9][A-Za-z0-9_-]{0,23})(?![A-Za-z0-9_-])")
MENTION_CHANNEL_RE = re.compile(r"(?<![A-Za-z0-9_-])@#([a-z][a-z0-9-]{0,23})(?![a-z0-9-])")
SCREENSHOT_RE = re.compile(r"^Screenshot:\s*(.+?)\s*\|\s*(.+)$", re.MULTILINE)

ROLE_TEMPLATES = {
    "coordinator": "swarm-coordinator",
    "worker": "swarm-worker",
    "verifier": "swarm-verifier",
    "helper": "swarm-helper",
    "monitor": "swarm-monitor",
    "narrator": "swarm-narrator",
}

VALID_WS_STATES = {"queued", "active", "blocked", "review", "done", "failed"}
VALID_ATT_KINDS = {"decision", "failure", "review", "stuck", "quota", "error", "fyi"}
VALID_ATT_SEVERITIES = {"high", "med", "low"}
VALID_ACTION_TYPES = {"open_conv", "board_post", "url", "file"}


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def swarm_home() -> pathlib.Path:
    env_home = os.environ.get("HERDR_SWARM_HOME")
    return pathlib.Path(env_home).expanduser().resolve() if env_home else DEFAULT_SWARM_HOME


def hc_bin() -> str:
    return os.environ.get("HERDR_SWARM_HC_BIN", "hc")


def herdr_app_bin() -> str:
    return os.environ.get("HERDR_SWARM_APP_BIN", "herdr-app")


def atomic_write_text(path: pathlib.Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp")
    tmp.write_text(content, encoding="utf-8")
    os.replace(tmp, path)


def atomic_write_json(path: pathlib.Path, data: Any) -> None:
    atomic_write_text(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def read_json(path: pathlib.Path, default: Any = None) -> Any:
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return default


@contextlib.contextmanager
def swarm_lock(swarm_dir: pathlib.Path):
    swarm_dir.mkdir(parents=True, exist_ok=True)
    lock_path = swarm_dir / ".lock"
    with open(lock_path, "a+", encoding="utf-8") as fh:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


def is_system_wildcard_member(name: str) -> bool:
    low = name.lower()
    if low == "coordinator":
        return True
    base = re.sub(r"-\d+$", "", low)
    return base in {"monitor", "narrator"}


def is_monitor_name(name: str) -> bool:
    return re.sub(r"-\d+$", "", name.lower()) == "monitor"


def is_narrator_name(name: str) -> bool:
    return re.sub(r"-\d+$", "", name.lower()) == "narrator"


def strip_shard_suffix(name: str) -> str:
    return re.sub(r"-\d+$", "", name.lower())


def validate_member_name(name: str) -> str:
    if not MEMBER_NAME_RE.match(name):
        raise SystemExit(
            f"Invalid member name '{name}': must match ^[a-z0-9][a-z0-9_-]{{0,23}}$ (lowercase, <=24 chars)."
        )
    if name == "all" or name == "coordinator" or name.startswith("coordinator-"):
        raise SystemExit(f"Reserved member name '{name}': cannot use 'all', 'coordinator', or 'coordinator-*'.")
    return name


def validate_channel_name(channel: str) -> str:
    if not CHANNEL_NAME_RE.match(channel) or channel in RESERVED_CHANNELS:
        raise SystemExit(
            f"Invalid channel name '{channel}': must match ^[a-z][a-z0-9-]{{0,23}}$ and cannot be main/all/here."
        )
    return channel


def resolve_swarm_dir(dir_arg: Optional[str]) -> pathlib.Path:
    if dir_arg:
        p = pathlib.Path(dir_arg).expanduser().resolve()
        if not (p / "meta.json").exists():
            # Allow passing swarm_id under swarm_home()
            alt = swarm_home() / dir_arg
            if (alt / "meta.json").exists():
                return alt
        return p
    env_dir = os.environ.get("HERDR_SWARM_DIR")
    if env_dir:
        return pathlib.Path(env_dir).expanduser().resolve()
    latest = read_json(swarm_home() / "latest.json")
    if latest and latest.get("swarm_dir"):
        p = pathlib.Path(latest["swarm_dir"])
        if (p / "meta.json").exists():
            return p
    raise SystemExit("No swarm directory specified and no latest swarm found. Pass --dir <swarm_dir> or run init first.")


def run_cmd(
    argv: Sequence[str],
    *,
    cwd: Optional[str] = None,
    timeout: int = 90,
    check: bool = False,
) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        list(argv),
        cwd=cwd,
        text=True,
        capture_output=True,
        timeout=timeout,
    )
    if check and proc.returncode != 0:
        msg = proc.stderr.strip() or proc.stdout.strip() or f"exit {proc.returncode}"
        raise RuntimeError(f"Command failed ({' '.join(argv)}): {msg}")
    return proc


def hc_json(args: Sequence[str], *, timeout: int = 90) -> Tuple[bool, Any, str]:
    arg_list = list(args)
    if "--" in arg_list:
        sep_idx = arg_list.index("--")
        if "--json" not in arg_list[:sep_idx]:
            arg_list.insert(sep_idx, "--json")
    elif "--json" not in arg_list:
        arg_list.append("--json")
    cmd = [hc_bin(), *arg_list]
    try:
        proc = run_cmd(cmd, timeout=timeout)
    except FileNotFoundError:
        return False, None, f"hc binary not found: {hc_bin()}"
    except subprocess.TimeoutExpired:
        return False, None, f"hc command timed out: {' '.join(cmd)}"
    out = proc.stdout.strip()
    err = proc.stderr.strip()
    if proc.returncode != 0:
        return False, None, err or out or f"hc exited with code {proc.returncode}"
    if not out:
        return True, None, ""
    try:
        return True, json.loads(out), ""
    except json.JSONDecodeError:
        return True, out, ""


def hc_read_screen(terminal_addr: str, *, timeout: int = 15) -> Tuple[bool, str]:
    try:
        proc = run_cmd([hc_bin(), "read", "--lines", "0", terminal_addr], timeout=timeout)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return False, ""
    if proc.returncode != 0:
        return False, ""
    return True, proc.stdout


def read_template_body(template: str) -> str:
    xdg = os.environ.get("XDG_CONFIG_HOME")
    cfg_root = pathlib.Path(xdg).expanduser() if xdg else (pathlib.Path.home() / ".config")
    tmpl_path = cfg_root / "herdr-core" / "templates" / f"{template}.md"
    if not tmpl_path.is_file():
        return ""
    try:
        text = tmpl_path.read_text(encoding="utf-8")
    except OSError:
        return ""
    if text.startswith("---\n") or text.startswith("---\r\n"):
        parts = re.split(r"^---\s*$", text, maxsplit=2, flags=re.MULTILINE)
        if len(parts) == 3:
            return parts[2].strip()
    return text.strip()


def maybe_recover_unstarted_first_message(
    terminal_addr: str,
    template: str,
    first_msg: str,
    first_message_status: Dict[str, Any],
) -> Dict[str, Any]:
    """Safely recover when a booting TUI drops the initial template prompt.

    Verifies live OSC status (`hc get`) and visible screen (`hc read --lines 0`)
    after a brief settle pause before resending, avoiding duplicate delivery.
    """
    delay_s = float(os.environ.get("HERDR_SWARM_RETRY_DELAY_S", "2.0"))
    if delay_s > 0:
        time.sleep(delay_s)

    ok_get, term_detail, _ = hc_json(["get", terminal_addr], timeout=15)
    if not ok_get or not isinstance(term_detail, dict):
        return first_message_status
    info = extract_hc_status(term_detail)
    if info["hc_state"] != "live":
        return first_message_status
    if info["hc_status"] in {"working", "done", "blocked", "error"} or (info.get("turn") or 0) > 0:
        return {**first_message_status, "started": True}

    ok_read, screen_text = hc_read_screen(terminal_addr)
    if not ok_read or "[HERDR-SWARM CONTEXT]" in screen_text:
        return first_message_status

    body = read_template_body(template)
    combined = f"{body}\n\n{first_msg}" if body else first_msg
    ok_send, send_res, err_send = hc_json(["send", terminal_addr, combined], timeout=30)
    updated = dict(first_message_status)
    updated["retried"] = True
    if ok_send and isinstance(send_res, dict):
        updated["started"] = bool(send_res.get("started", False))
        if "turn" in send_res:
            updated["turn"] = send_res["turn"]
    elif not ok_send:
        updated["retry_error"] = err_send
    return updated


def hc_live_terminals() -> Tuple[bool, Dict[str, Dict[str, Any]], str]:
    ok, data, err = hc_json(["ls", "--all"])
    if not ok:
        return False, {}, err
    items = data if isinstance(data, list) else (data.get("terminals", []) if isinstance(data, dict) else [])
    by_key: Dict[str, Dict[str, Any]] = {}
    for item in items:
        if not isinstance(item, dict):
            continue
        addr = item.get("address")
        name = item.get("name")
        if addr:
            by_key[addr] = item
        if name:
            by_key[name] = item
    return True, by_key, ""


def extract_hc_status(term: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    if not term:
        return {"hc_state": "missing", "hc_status": None, "status_ms": None, "turn": 0, "blocked_kind": None, "cwd": None}
    state = term.get("state") or "unknown"
    raw_status = term.get("status")
    if isinstance(raw_status, dict):
        status_word = raw_status.get("state")
        blocked_kind = raw_status.get("kind")
        status_msg = raw_status.get("msg")
    elif isinstance(raw_status, str):
        status_word = raw_status
        blocked_kind = None
        status_msg = None
    else:
        status_word = None
        blocked_kind = None
        status_msg = None
    fg = term.get("foreground") if isinstance(term.get("foreground"), dict) else {}
    return {
        "hc_state": state,
        "hc_status": status_word,
        "blocked_kind": blocked_kind,
        "status_msg": status_msg,
        "status_ms": term.get("status_ms"),
        "turn": term.get("turn", 0),
        "address": term.get("address"),
        "name": term.get("name"),
        "cwd": fg.get("cwd") or term.get("cwd"),
        "first_message": term.get("first_message"),
    }


def map_swarm_state(member: Dict[str, Any], hc_info: Dict[str, Any]) -> str:
    if member.get("state") == "killed":
        return "killed"
    hc_state = hc_info.get("hc_state")
    if hc_state in {"finished", "missing"}:
        # Coordinator may run in an external host without an hc terminal
        if member.get("role") == "coordinator" and not member.get("terminal_addr") and not member.get("terminal_name"):
            return "waiting"
        return "stopped"
    st = hc_info.get("hc_status")
    if st == "working":
        return "working"
    if st == "blocked":
        return "blocked"
    if st == "error":
        return "error"
    return "waiting"


def load_board(swarm_dir: pathlib.Path) -> List[Dict[str, Any]]:
    path = swarm_dir / "board.jsonl"
    if not path.exists():
        return []
    messages: List[Dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            messages.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return messages


def next_seq(messages: List[Dict[str, Any]]) -> int:
    return (messages[-1]["seq"] + 1) if messages else 1


def parse_mentions(text: str, members: Dict[str, Dict[str, Any]], channels: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
    raw_member_tokens = MENTION_MEMBER_RE.findall(text)
    raw_channel_tokens = MENTION_CHANNEL_RE.findall(text)

    mention_all = False
    matched_members: List[str] = []
    seen_members = set()

    for tok in raw_member_tokens:
        low = tok.lower()
        if low == "all":
            mention_all = True
            continue
        for mname in members:
            if mname.lower() == low or strip_shard_suffix(mname) == low:
                if mname not in seen_members:
                    seen_members.add(mname)
                    matched_members.append(mname)

    valid_channels: List[str] = []
    rejected_channels: List[str] = []
    seen_ch = set()
    for ch in raw_channel_tokens:
        if ch in seen_ch:
            continue
        seen_ch.add(ch)
        if ch == "main":
            rejected_channels.append(ch)
            continue
        ch_info = channels.get(ch)
        if ch_info and not ch_info.get("archived"):
            valid_channels.append(ch)
        else:
            rejected_channels.append(ch)

    return {
        "all": mention_all,
        "members": matched_members,
        "channels": valid_channels,
        "rejected_channels": rejected_channels,
    }


def member_effective_channels(member: Dict[str, Any]) -> List[str]:
    if is_system_wildcard_member(member["name"]):
        return ["*"]
    subs = [c for c in member.get("channels", []) if c != "main"]
    return ["main", *subs]


def member_default_channel(member: Dict[str, Any]) -> str:
    subs = [c for c in member.get("channels", []) if c not in {"main", "*"}]
    return subs[0] if subs else "main"


def message_visible_to(msg: Dict[str, Any], member: Dict[str, Any], explicit_channel: Optional[str] = None) -> bool:
    msg_ch = msg.get("channel") or "main"
    if explicit_channel == "*":
        return True
    if explicit_channel:
        return msg_ch == explicit_channel
    if is_system_wildcard_member(member["name"]):
        return True
    if msg_ch == "main":
        return True
    mentions = msg.get("mentions") or {}
    if member["name"] in (mentions.get("members") or []) or mentions.get("all"):
        return True
    subs = member.get("channels") or []
    if msg_ch not in subs:
        return False
    since_map = member.get("channel_since") or {}
    joined_seq = since_map.get(msg_ch, 0)
    return msg.get("seq", 0) >= joined_seq


def update_global_index(meta: Dict[str, Any], swarm_dir: pathlib.Path) -> None:
    home_dir = swarm_home()
    home_dir.mkdir(parents=True, exist_ok=True)
    entry = {
        "swarm_id": meta["id"],
        "swarm_dir": str(swarm_dir),
        "title": meta.get("title", ""),
        "repo_root": meta.get("repo_root", ""),
        "coordinator_terminal": meta.get("coordinator_terminal"),
        "status": meta.get("status", "active"),
        "overview_mode": meta.get("overview_mode", "pane"),
        "created_at": meta.get("created_at", now_iso()),
        "updated_at": now_iso(),
    }
    atomic_write_json(home_dir / "latest.json", entry)

    idx_path = home_dir / "index.json"
    idx = read_json(idx_path, {"swarms": []})
    swarms = idx.get("swarms", []) if isinstance(idx, dict) else []
    swarms = [s for s in swarms if s.get("swarm_id") != meta["id"]]
    swarms.insert(0, entry)
    atomic_write_json(idx_path, {"swarms": swarms[:50], "updated_at": now_iso()})


def append_message_locked(
    swarm_dir: pathlib.Path,
    *,
    sender: str,
    channel: str,
    text: str,
    members: Dict[str, Dict[str, Any]],
    channels: Dict[str, Dict[str, Any]],
    control: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    messages = load_board(swarm_dir)
    seq = next_seq(messages)
    mentions = {"all": False, "members": [], "channels": [], "rejected_channels": []} if control else parse_mentions(text, members, channels)
    screenshots = []
    if not control and not is_system_wildcard_member(sender):
        for m in SCREENSHOT_RE.finditer(text):
            screenshots.append({"path": m.group(1).strip(), "caption": m.group(2).strip()})
    record: Dict[str, Any] = {
        "seq": seq,
        "ts": now_iso(),
        "from": sender,
        "channel": channel,
        "text": text,
        "mentions": mentions,
        "control": control,
    }
    if screenshots:
        record["screenshots"] = screenshots
    board_path = swarm_dir / "board.jsonl"
    with open(board_path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, ensure_ascii=False) + "\n")

    if not control and sender in members:
        members[sender]["last_post_seq"] = seq
        members[sender]["last_post_time"] = record["ts"]
        members[sender]["last_read_seq"] = max(members[sender].get("last_read_seq", 0), seq)
    return record


def resolve_worktree_base() -> pathlib.Path:
    env_wt = os.environ.get("HERDR_SWARM_WORKTREE_ROOT")
    if env_wt:
        return pathlib.Path(env_wt).expanduser().resolve()
    cfg = read_json(HERDR_APP_SETTINGS, {})
    wt_dir = None
    if isinstance(cfg, dict):
        wt = cfg.get("worktrees")
        if isinstance(wt, dict) and isinstance(wt.get("directory"), str) and wt["directory"].strip():
            wt_dir = wt["directory"].strip()
    if wt_dir:
        return pathlib.Path(wt_dir).expanduser().resolve()
    return DEFAULT_WORKTREE_ROOT


def create_git_worktree(repo_root: pathlib.Path, swarm_id: str, member_name: str, base_ref: str = "HEAD") -> Tuple[pathlib.Path, str]:
    if not resolve_git_root(repo_root):
        raise SystemExit(
            f"Cannot create git worktree: '{repo_root}' is not inside a git repository. "
            "Use --workspace inherit with non-overlapping file ownership instead."
        )
    repo_name = repo_root.name or "repo"
    short_id = swarm_id.split("-")[-1] if "-" in swarm_id else swarm_id[:8]
    branch = f"swarm/{short_id}/{member_name}"
    safe_branch_dir = branch.replace("/", "-")
    dest = resolve_worktree_base() / repo_name / safe_branch_dir
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        raise SystemExit(f"Worktree path already exists: {dest}")
    run_cmd(["git", "worktree", "add", "-b", branch, str(dest), base_ref], cwd=str(repo_root), check=True)
    return dest, branch


def resolve_git_root(path: pathlib.Path) -> Optional[pathlib.Path]:
    proc = run_cmd(["git", "rev-parse", "--show-toplevel"], cwd=str(path))
    if proc.returncode == 0 and proc.stdout.strip():
        return pathlib.Path(proc.stdout.strip()).resolve()
    return None


def wake_targets_via_hc(
    swarm_dir: pathlib.Path,
    meta: Dict[str, Any],
    members: Dict[str, Dict[str, Any]],
    record: Dict[str, Any],
    *,
    no_wake: bool = False,
) -> Dict[str, Any]:
    report: Dict[str, Any] = {"woken": [], "skipped_blocked": [], "skipped_offline": [], "errors": []}
    if no_wake or record.get("control"):
        return report

    sender = record["from"]
    mentions = record.get("mentions") or {}
    targets: List[str] = []
    seen = set()

    def add_target(name: str) -> None:
        if name == sender or name in seen:
            return
        m = members.get(name)
        if not m or m.get("state") == "killed":
            return
        seen.add(name)
        targets.append(name)

    for mname in mentions.get("members") or []:
        add_target(mname)

    if mentions.get("all"):
        for mname in members:
            if is_monitor_name(mname) or is_narrator_name(mname):
                continue
            add_target(mname)

    for ch in mentions.get("channels") or []:
        for mname, m in members.items():
            if is_system_wildcard_member(mname) or ch in (m.get("channels") or []):
                if is_monitor_name(mname):
                    continue
                add_target(mname)

    # If monitor is dormant and a new non-[done] post arrives, wake monitor so it can resume watching
    mon_state = read_json(swarm_dir / "monitor_state.json", {}) or {}
    if mon_state.get("dormant") and not (sender == "coordinator" and record["text"].strip().startswith("[done]")):
        for mname, m in members.items():
            if is_monitor_name(mname) and m.get("state") != "killed" and mname != sender:
                add_target(mname)

    # Also nudge a live narrator gently on new non-narrator posts (debounced unless explicitly mentioned)
    narrator_targets = [
        mname
        for mname, m in members.items()
        if is_narrator_name(mname) and m.get("state") != "killed" and mname != sender
    ]
    explicit_narrator = any(is_narrator_name(t) for t in targets)
    narrator_state_path = swarm_dir / ".narrator_wake.json"
    narrator_wake_info = read_json(narrator_state_path, {}) or {}
    now_ts = time.time()
    for nname in narrator_targets:
        if explicit_narrator:
            break
        last_wake = float(narrator_wake_info.get(nname, 0))
        if now_ts - last_wake >= 5.0:
            add_target(nname)
            narrator_wake_info[nname] = now_ts
    if narrator_targets and not explicit_narrator:
        atomic_write_json(narrator_state_path, narrator_wake_info)

    if not targets:
        return report

    ok_ls, live_map, err_ls = hc_live_terminals()
    if not ok_ls:
        report["errors"].append(f"hc ls failed: {err_ls}")
        return report

    script_path = pathlib.Path(__file__).resolve()
    preview = " ".join(record["text"].split())
    if len(preview) > 220:
        preview = preview[:217] + "..."

    for tname in targets:
        member = members[tname]
        t_ref = member.get("terminal_addr") or member.get("terminal_name")
        if not t_ref:
            report["skipped_offline"].append({"member": tname, "reason": "no_hc_terminal"})
            continue
        term = live_map.get(member.get("terminal_addr", "")) or live_map.get(member.get("terminal_name", ""))
        info = extract_hc_status(term)
        if info["hc_state"] != "live":
            report["skipped_offline"].append({"member": tname, "terminal": t_ref, "reason": info["hc_state"]})
            continue
        if info["hc_status"] == "blocked":
            report["skipped_blocked"].append(
                {"member": tname, "terminal": t_ref, "kind": info.get("blocked_kind") or "blocked"}
            )
            continue
        # Narrator debounce: if already working and not explicitly mentioned, skip interrupting it
        if is_narrator_name(tname) and not explicit_narrator and info["hc_status"] == "working":
            continue

        last_read = member.get("last_read_seq", 0)
        msg = (
            f"[swarm #{record['seq']} #{record['channel']} from {sender}] {preview} "
            f"(Read: python3 {script_path} read --dir {swarm_dir} --as {tname} --since {last_read})"
        )
        ok_send, _, err_send = hc_json(["send", t_ref, msg])
        if ok_send:
            report["woken"].append({"member": tname, "terminal": t_ref})
        else:
            report["errors"].append({"member": tname, "terminal": t_ref, "error": err_send})
    return report


def cmd_init(args: argparse.Namespace) -> None:
    repo_path = pathlib.Path(args.repo or os.getcwd()).expanduser().resolve()
    git_root = resolve_git_root(repo_path) or repo_path
    slug = re.sub(r"[^a-z0-9]+", "-", args.title.lower()).strip("-")[:24] or "swarm"
    swarm_id = args.id or f"{dt.datetime.now().strftime('%Y%m%d-%H%M%S')}-{slug}-{secrets.token_hex(2)}"
    swarm_dir = pathlib.Path(args.dir).expanduser().resolve() if args.dir else (swarm_home() / swarm_id)
    if (swarm_dir / "meta.json").exists():
        raise SystemExit(f"Swarm already exists at {swarm_dir}")
    swarm_dir.mkdir(parents=True, exist_ok=True)

    coord_terminal = args.coordinator_terminal or os.environ.get("HC_TERMINAL_ID") or None
    meta = {
        "schema_version": SCHEMA_VERSION,
        "id": swarm_id,
        "title": args.title,
        "repo_root": str(git_root),
        "launch_cwd": str(repo_path),
        "coordinator_terminal": coord_terminal,
        "overview_mode": args.overview_mode,
        "status": "active",
        "created_at": now_iso(),
        "updated_at": now_iso(),
    }
    channels = {
        "main": {
            "name": "main",
            "topic": "Swarm-wide decisions, cross-area asks, and final results",
            "created_by": "coordinator",
            "created_at": now_iso(),
            "archived": False,
        }
    }
    members = {
        "coordinator": {
            "name": "coordinator",
            "role": "coordinator",
            "template": ROLE_TEMPLATES["coordinator"],
            "terminal_name": coord_terminal,
            "terminal_addr": coord_terminal,
            "parent_terminal": None,
            "added_by": "user",
            "cwd": str(repo_path),
            "workspace_mode": "inherit",
            "branch": None,
            "channels": ["*"],
            "channel_since": {},
            "state": "active",
            "last_read_seq": 0,
            "last_post_seq": 0,
            "last_post_time": None,
            "created_at": now_iso(),
            "killed_at": None,
        }
    }

    with swarm_lock(swarm_dir):
        atomic_write_json(swarm_dir / "meta.json", meta)
        atomic_write_json(swarm_dir / "channels.json", channels)
        atomic_write_json(swarm_dir / "members.json", members)
        (swarm_dir / "board.jsonl").touch(exist_ok=True)
        update_global_index(meta, swarm_dir)

    result = {
        "swarm_id": swarm_id,
        "swarm_dir": str(swarm_dir),
        "title": args.title,
        "repo_root": str(git_root),
        "coordinator_terminal": coord_terminal,
        "overview_mode": args.overview_mode,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))


def cmd_title(args: argparse.Namespace) -> None:
    swarm_dir = resolve_swarm_dir(args.dir)
    with swarm_lock(swarm_dir):
        meta = read_json(swarm_dir / "meta.json")
        meta["title"] = args.title
        meta["updated_at"] = now_iso()
        atomic_write_json(swarm_dir / "meta.json", meta)
        update_global_index(meta, swarm_dir)
    print(json.dumps({"swarm_id": meta["id"], "title": meta["title"]}, ensure_ascii=False))


def cmd_channel(args: argparse.Namespace) -> None:
    swarm_dir = resolve_swarm_dir(args.dir)
    with swarm_lock(swarm_dir):
        channels = read_json(swarm_dir / "channels.json", {})
        members = read_json(swarm_dir / "members.json", {})
        actor = args.as_member or "coordinator"

        if args.op == "list":
            out = []
            for cname, cinfo in channels.items():
                subs = [
                    mname
                    for mname, m in members.items()
                    if m.get("state") != "killed" and (cname == "main" or cname in (m.get("channels") or []))
                ]
                out.append({**cinfo, "subscribers": subs, "subscriber_count": len(subs)})
            print(json.dumps({"channels": out}, ensure_ascii=False, indent=2))
            return

        if args.op == "create":
            cname = validate_channel_name(args.channel)
            if cname in channels:
                raise SystemExit(f"Channel '{cname}' already exists.")
            channels[cname] = {
                "name": cname,
                "topic": args.topic or "",
                "created_by": actor,
                "created_at": now_iso(),
                "archived": False,
            }
            rec = append_message_locked(
                swarm_dir,
                sender=actor,
                channel=cname,
                text=f"[channel create #{cname}] {args.topic or ''}".strip(),
                members=members,
                channels=channels,
                control={"op": "create", "channel": cname, "topic": args.topic or ""},
            )
            atomic_write_json(swarm_dir / "channels.json", channels)
            print(json.dumps({"ok": True, "channel": channels[cname], "seq": rec["seq"]}, ensure_ascii=False))
            return

        if args.op == "archive":
            cname = validate_channel_name(args.channel)
            if cname not in channels:
                raise SystemExit(f"Unknown channel '{cname}'.")
            channels[cname]["archived"] = True
            channels[cname]["archived_at"] = now_iso()
            rec = append_message_locked(
                swarm_dir,
                sender=actor,
                channel=cname,
                text=f"[channel archive #{cname}]",
                members=members,
                channels=channels,
                control={"op": "archive", "channel": cname},
            )
            atomic_write_json(swarm_dir / "channels.json", channels)
            print(json.dumps({"ok": True, "channel": channels[cname], "seq": rec["seq"]}, ensure_ascii=False))
            return

        if args.op in {"subscribe", "unsubscribe"}:
            cname = validate_channel_name(args.channel)
            if cname not in channels:
                raise SystemExit(f"Unknown channel '{cname}'.")
            target = args.member
            if not target or target not in members:
                raise SystemExit(f"Unknown member '{target}'.")
            if actor != "coordinator" and target != actor and members[target].get("added_by") != actor:
                raise SystemExit(f"Permission denied: '{actor}' can only manage channels for itself or its own helpers.")
            subs = [c for c in members[target].get("channels", []) if c != "*"]
            since_map = members[target].setdefault("channel_since", {})
            if args.op == "subscribe":
                if cname not in subs:
                    subs.append(cname)
                rec = append_message_locked(
                    swarm_dir,
                    sender=actor,
                    channel=cname,
                    text=f"[channel subscribe #{cname} {target}]",
                    members=members,
                    channels=channels,
                    control={"op": "subscribe", "channel": cname, "member": target},
                )
                since_map[cname] = rec["seq"]
            else:
                subs = [c for c in subs if c != cname]
                rec = append_message_locked(
                    swarm_dir,
                    sender=actor,
                    channel=cname,
                    text=f"[channel unsubscribe #{cname} {target}]",
                    members=members,
                    channels=channels,
                    control={"op": "unsubscribe", "channel": cname, "member": target},
                )
            members[target]["channels"] = subs
            atomic_write_json(swarm_dir / "members.json", members)
            print(json.dumps({"ok": True, "member": target, "channels": subs, "seq": rec["seq"]}, ensure_ascii=False))
            return


def build_first_message(
    *,
    swarm_dir: pathlib.Path,
    swarm_id: str,
    member_name: str,
    role: str,
    added_by: str,
    channel: str,
    cursor_seq: int,
    cwd: str,
    workspace_mode: str,
    branch: Optional[str],
    brief: str,
) -> str:
    script_path = pathlib.Path(__file__).resolve()
    header = [
        "[HERDR-SWARM CONTEXT]",
        f"SWARM_ID: {swarm_id}",
        f"SWARM_DIR: {swarm_dir}",
        f"SWARMCTL: python3 {script_path}",
        f"MEMBER: {member_name}",
        f"ROLE: {role}",
        f"ADDED_BY: {added_by}",
        f"DEFAULT_CHANNEL: {channel}",
        f"CURSOR_SEQ: {cursor_seq}",
        f"WORKSPACE: {cwd} (mode={workspace_mode}, branch={branch or 'inherit'})",
        "---",
        brief.strip(),
    ]
    return "\n".join(header)


def spawn_single_member(
    *,
    swarm_dir: pathlib.Path,
    meta: Dict[str, Any],
    members: Dict[str, Dict[str, Any]],
    channels: Dict[str, Dict[str, Any]],
    name: str,
    role: str,
    template: str,
    added_by: str,
    brief: str,
    workspace_mode: str,
    explicit_cwd: Optional[str],
    base_ref: str,
    sub_channels: List[str],
    space_id: Optional[str],
    tab_id: Optional[str],
    dry_run: bool,
) -> Dict[str, Any]:
    validate_member_name(name)
    if name in members:
        prev = members[name]
        raise SystemExit(
            f"Member name '{name}' already exists (state={prev.get('state')}). Killed names cannot be reused; pick '{name}-2'."
        )
    for ch in sub_channels:
        if ch != "main":
            if ch not in channels or channels[ch].get("archived"):
                raise SystemExit(f"Channel '{ch}' does not exist or is archived.")

    repo_root = pathlib.Path(meta["repo_root"])
    branch: Optional[str] = None
    if workspace_mode == "worktree":
        if dry_run:
            short_id = meta["id"].split("-")[-1]
            branch = f"swarm/{short_id}/{name}"
            cwd_path = resolve_worktree_base() / repo_root.name / branch.replace("/", "-")
        else:
            cwd_path, branch = create_git_worktree(repo_root, meta["id"], name, base_ref=base_ref)
    else:
        cwd_path = pathlib.Path(explicit_cwd).expanduser().resolve() if explicit_cwd else repo_root

    default_ch = sub_channels[0] if sub_channels else "main"
    # Pre-register placeholder entry so parse_mentions recognizes @<name> in the opening brief
    members[name] = {
        "name": name,
        "role": role,
        "channels": ["*"] if is_system_wildcard_member(name) else list(sub_channels),
        "state": "active",
    }
    # Public brief posted to the board as added_by
    brief_record = append_message_locked(
        swarm_dir,
        sender=added_by,
        channel=default_ch,
        text=f"@{name} {brief.strip()}",
        members=members,
        channels=channels,
    )
    cursor_seq = brief_record["seq"]

    short_swarm = re.sub(r"[^a-z0-9]", "", meta["id"].split("-")[-1].lower())[:6] or "sw"
    hc_name = f"sw-{short_swarm}-{name}"[:32]

    first_msg = build_first_message(
        swarm_dir=swarm_dir,
        swarm_id=meta["id"],
        member_name=name,
        role=role,
        added_by=added_by,
        channel=default_ch,
        cursor_seq=cursor_seq,
        cwd=str(cwd_path),
        workspace_mode=workspace_mode,
        branch=branch,
        brief=brief,
    )

    parent_term = None
    if added_by in members:
        parent_term = members[added_by].get("terminal_addr") or members[added_by].get("terminal_name")
    if not parent_term:
        parent_term = os.environ.get("HC_TERMINAL_ID")

    hc_run_args = [
        "run",
        "--bg",
        "--json",
        "--name",
        hc_name,
        "--cwd",
        str(cwd_path),
        "--label",
        f"swarm.id={meta['id']}",
        "--label",
        f"swarm.member={name}",
        "--label",
        f"swarm.role={role}",
        "--label",
        f"swarm.dir={swarm_dir}",
    ]
    if parent_term:
        hc_run_args.extend(["--parent", parent_term])
    if space_id:
        hc_run_args.extend(["--label", f"herdr.space={space_id}"])
    if tab_id:
        hc_run_args.extend(["--label", f"herdr.tab={tab_id}"])
    hc_run_args.extend([template, first_msg])

    terminal_addr: Optional[str] = None
    first_message_status: Any = None
    launch_error: Optional[str] = None
    if dry_run:
        terminal_addr = f"dry-{hc_name}"
        first_message_status = {"sent": True, "dry_run": True}
    else:
        ok, res, err = hc_json(hc_run_args, timeout=90)
        if ok and isinstance(res, dict):
            terminal_addr = res.get("address") or hc_name
            first_message_status = res.get("first_message")
            if (
                terminal_addr
                and isinstance(first_message_status, dict)
                and first_message_status.get("sent") is True
                and first_message_status.get("started") is False
            ):
                first_message_status = maybe_recover_unstarted_first_message(
                    terminal_addr, template, first_msg, first_message_status
                )
        else:
            launch_error = err or "hc run failed"

    since_map = {ch: cursor_seq for ch in sub_channels if ch != "main"}
    member_entry = {
        "name": name,
        "role": role,
        "template": template,
        "terminal_name": hc_name,
        "terminal_addr": terminal_addr,
        "parent_terminal": parent_term,
        "added_by": added_by,
        "cwd": str(cwd_path),
        "workspace_mode": workspace_mode,
        "branch": branch,
        "channels": ["*"] if is_system_wildcard_member(name) else list(sub_channels),
        "channel_since": since_map,
        "state": "active",
        "last_read_seq": cursor_seq,
        "last_post_seq": 0,
        "last_post_time": None,
        "created_at": now_iso(),
        "killed_at": None,
    }
    members[name] = member_entry

    return {
        "member": name,
        "role": role,
        "template": template,
        "terminal_name": hc_name,
        "terminal_addr": terminal_addr,
        "cwd": str(cwd_path),
        "branch": branch,
        "brief_seq": cursor_seq,
        "first_message": first_message_status,
        "launch_error": launch_error,
    }


def cmd_add(args: argparse.Namespace) -> None:
    swarm_dir = resolve_swarm_dir(args.dir)
    role = args.role
    template = args.template or ROLE_TEMPLATES[role]
    added_by = args.as_member or "coordinator"

    with swarm_lock(swarm_dir):
        meta = read_json(swarm_dir / "meta.json")
        members = read_json(swarm_dir / "members.json", {})
        channels = read_json(swarm_dir / "channels.json", {})

        if added_by not in members:
            raise SystemExit(f"Unknown adder '{added_by}'.")
        if role in {"monitor", "narrator"} and added_by != "coordinator":
            raise SystemExit(f"Only coordinator can add role '{role}'.")

        # Determine channel subscription list
        if args.channels:
            sub_channels = [c.strip() for c in args.channels.split(",") if c.strip() and c.strip() != "main"]
        elif added_by != "coordinator":
            # Helper inherits adder's channels
            sub_channels = [c for c in members[added_by].get("channels", []) if c not in {"*", "main"}]
        else:
            sub_channels = []

        # Determine workspace mode
        workspace_mode = args.workspace
        if role in {"verifier", "monitor", "narrator"} and workspace_mode == "worktree":
            raise SystemExit(f"Read-only role '{role}' should use workspace 'inherit', not 'worktree'.")

        # Build list of (name, brief) to spawn
        specs: List[Tuple[str, str]] = []
        if args.tasks:
            for idx, slice_text in enumerate(args.tasks, start=1):
                specs.append((f"{args.name}-{idx}", f"{args.brief.strip()}\n\nAssigned slice:\n{slice_text.strip()}"))
        elif args.count and args.count > 1:
            for idx in range(1, args.count + 1):
                specs.append((f"{args.name}-{idx}", args.brief.strip()))
        else:
            specs.append((args.name, args.brief.strip()))

        created = []
        for mname, mbrief in specs:
            info = spawn_single_member(
                swarm_dir=swarm_dir,
                meta=meta,
                members=members,
                channels=channels,
                name=mname,
                role=role,
                template=template,
                added_by=added_by,
                brief=mbrief,
                workspace_mode=workspace_mode,
                explicit_cwd=args.cwd,
                base_ref=args.base_ref,
                sub_channels=sub_channels,
                space_id=args.space,
                tab_id=args.tab,
                dry_run=args.dry_run,
            )
            created.append(info)

        if role == "narrator":
            meta["overview_mode"] = "narrator"
        meta["updated_at"] = now_iso()
        atomic_write_json(swarm_dir / "members.json", members)
        atomic_write_json(swarm_dir / "meta.json", meta)
        update_global_index(meta, swarm_dir)

    print(json.dumps({"ok": True, "added": created}, ensure_ascii=False, indent=2))


def cmd_post(args: argparse.Namespace) -> None:
    swarm_dir = resolve_swarm_dir(args.dir)
    sender = args.as_member
    text = args.text if args.text is not None else sys.stdin.read()
    text = text.strip()
    if not text:
        raise SystemExit("Post text cannot be empty.")

    with swarm_lock(swarm_dir):
        meta = read_json(swarm_dir / "meta.json")
        members = read_json(swarm_dir / "members.json", {})
        channels = read_json(swarm_dir / "channels.json", {})

        if sender not in members:
            raise SystemExit(f"Unknown member '{sender}'.")
        if is_narrator_name(sender):
            raise SystemExit("Narrator is strictly read-only on the board and must never call post.")
        if members[sender].get("state") == "killed":
            raise SystemExit(f"Killed member '{sender}' cannot post.")

        channel = args.channel or member_default_channel(members[sender])
        if channel not in channels:
            raise SystemExit(f"Unknown channel '{channel}'.")
        if channels[channel].get("archived"):
            raise SystemExit(f"Channel '{channel}' is archived and accepts no new posts.")

        record = append_message_locked(
            swarm_dir,
            sender=sender,
            channel=channel,
            text=text,
            members=members,
            channels=channels,
        )

        # Coordinator un-mentioned [done] marks swarm done
        mentions = record.get("mentions") or {}
        if (
            sender == "coordinator"
            and text.startswith("[done]")
            and not mentions.get("members")
            and not mentions.get("all")
            and not mentions.get("channels")
        ):
            meta["status"] = "done"

        meta["updated_at"] = now_iso()
        atomic_write_json(swarm_dir / "members.json", members)
        atomic_write_json(swarm_dir / "meta.json", meta)
        update_global_index(meta, swarm_dir)
        members_snapshot = json.loads(json.dumps(members))

    wake_report = wake_targets_via_hc(swarm_dir, meta, members_snapshot, record, no_wake=args.no_wake)
    out = {
        "ok": True,
        "seq": record["seq"],
        "channel": record["channel"],
        "mentions": record["mentions"],
        "wake": wake_report,
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))


def cmd_read(args: argparse.Namespace) -> None:
    swarm_dir = resolve_swarm_dir(args.dir)
    reader = args.as_member
    with swarm_lock(swarm_dir):
        members = read_json(swarm_dir / "members.json", {})
        messages = load_board(swarm_dir)
        if reader not in members:
            raise SystemExit(f"Unknown member '{reader}'.")
        member = members[reader]

        since = args.since if args.since is not None else member.get("last_read_seq", 0)
        visible = [
            m
            for m in messages
            if m.get("seq", 0) > since and message_visible_to(m, member, explicit_channel=args.channel)
        ]
        if not args.include_control:
            visible = [m for m in visible if not m.get("control")]

        has_more = len(visible) > args.limit
        page = visible[: args.limit]
        highest_seen = page[-1]["seq"] if page else since
        if args.update_cursor and highest_seen > member.get("last_read_seq", 0):
            member["last_read_seq"] = highest_seen
            atomic_write_json(swarm_dir / "members.json", members)

        head_seq = messages[-1]["seq"] if messages else 0

    if args.json:
        print(
            json.dumps(
                {
                    "reader": reader,
                    "since": since,
                    "last_seq": highest_seen,
                    "head_seq": head_seq,
                    "has_more": has_more,
                    "messages": page,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return

    if not page:
        print(f"(no new messages since #{since}; head=#{head_seq}, LAST={highest_seen})")
        return
    for msg in page:
        ch = msg.get("channel", "main")
        print(f"#{msg['seq']} [{msg['ts']}] ({ch}) {msg['from']}: {msg['text']}")
    more_note = " (more available; call again with --since LAST)" if has_more else ""
    print(f"--- LAST={highest_seen} head=#{head_seq}{more_note}")


def compute_status(swarm_dir: pathlib.Path, *, skip_hc: bool = False) -> Dict[str, Any]:
    meta = read_json(swarm_dir / "meta.json", {})
    members = read_json(swarm_dir / "members.json", {})
    channels = read_json(swarm_dir / "channels.json", {})
    messages = load_board(swarm_dir)
    head_seq = messages[-1]["seq"] if messages else 0

    hc_ok = False
    live_map: Dict[str, Dict[str, Any]] = {}
    hc_err = ""
    if not skip_hc:
        hc_ok, live_map, hc_err = hc_live_terminals()

    roster = {}
    for mname, m in members.items():
        term = None
        if hc_ok:
            term = live_map.get(m.get("terminal_addr", "")) or live_map.get(m.get("terminal_name", ""))
        hc_info = extract_hc_status(term) if hc_ok else {"hc_state": "unknown", "hc_status": None, "status_ms": None, "turn": 0}
        state = "killed" if m.get("state") == "killed" else (map_swarm_state(m, hc_info) if hc_ok else m.get("state", "active"))

        unread = 0
        for msg in messages:
            if msg.get("control"):
                continue
            if msg.get("seq", 0) > m.get("last_read_seq", 0) and message_visible_to(msg, m):
                unread += 1

        roster[mname] = {
            "name": mname,
            "role": m.get("role"),
            "template": m.get("template"),
            "state": state,
            "hc_state": hc_info.get("hc_state"),
            "hc_status": hc_info.get("hc_status"),
            "blocked_kind": hc_info.get("blocked_kind"),
            "terminal_name": m.get("terminal_name"),
            "terminal_addr": hc_info.get("address") or m.get("terminal_addr"),
            "added_by": m.get("added_by"),
            "cwd": hc_info.get("cwd") or m.get("cwd"),
            "workspace_mode": m.get("workspace_mode"),
            "branch": m.get("branch"),
            "channels": member_effective_channels(m),
            "last_read_seq": m.get("last_read_seq", 0),
            "last_post_seq": m.get("last_post_seq", 0),
            "last_post_time": m.get("last_post_time"),
            "unread": unread,
            "turn": hc_info.get("turn", 0),
            "status_ms": hc_info.get("status_ms"),
        }

    return {
        "swarm_id": meta.get("id"),
        "swarm_dir": str(swarm_dir),
        "title": meta.get("title"),
        "status": meta.get("status"),
        "overview_mode": meta.get("overview_mode"),
        "head_seq": head_seq,
        "hc_connected": hc_ok,
        "hc_error": hc_err or None,
        "channels": list(channels.keys()),
        "members": roster,
    }


def cmd_status(args: argparse.Namespace) -> None:
    swarm_dir = resolve_swarm_dir(args.dir)
    st = compute_status(swarm_dir, skip_hc=args.no_hc)
    if args.json:
        print(json.dumps(st, ensure_ascii=False, indent=2))
        return
    print(f"Swarm: {st['title']} ({st['swarm_id']}) [{st['status']}] head=#{st['head_seq']}")
    print(f"Dir:   {st['swarm_dir']}")
    for mname, info in st["members"].items():
        ch_str = ",".join(info["channels"])
        wt_str = f" branch={info['branch']}" if info.get("branch") else ""
        extra = f" ({info['blocked_kind']})" if info.get("blocked_kind") else ""
        print(
            f"  - {mname:18s} role={info['role']:11s} state={info['state']:8s}{extra} "
            f"term={str(info['terminal_addr'] or info['terminal_name'] or '-'):16s} "
            f"read=#{info['last_read_seq']} post=#{info['last_post_seq']} unread={info['unread']} ch=[{ch_str}]{wt_str}"
        )


def check_worktree_clean(worktree_path: pathlib.Path, repo_root: pathlib.Path, branch: Optional[str]) -> List[str]:
    issues: List[str] = []
    if not worktree_path.exists():
        return issues
    proc = run_cmd(["git", "status", "--porcelain"], cwd=str(worktree_path))
    if proc.returncode == 0 and proc.stdout.strip():
        issues.append("uncommitted changes in worktree")
    if branch:
        merged = run_cmd(["git", "branch", "--merged", "HEAD"], cwd=str(repo_root))
        if merged.returncode == 0:
            merged_branches = [line.strip().lstrip("*+ ") for line in merged.stdout.splitlines()]
            if branch not in merged_branches:
                # Check if branch actually has commits ahead of HEAD
                ahead = run_cmd(["git", "rev-list", "--count", f"HEAD..{branch}"], cwd=str(repo_root))
                if ahead.returncode == 0 and ahead.stdout.strip().isdigit() and int(ahead.stdout.strip()) > 0:
                    issues.append(f"branch '{branch}' has {ahead.stdout.strip()} unmerged commit(s)")
    return issues


def kill_member_record(
    swarm_dir: pathlib.Path,
    meta: Dict[str, Any],
    members: Dict[str, Dict[str, Any]],
    target: str,
    *,
    force: bool,
    keep_worktree: bool,
    dry_run: bool,
) -> Dict[str, Any]:
    m = members[target]
    orphaned_helpers = [
        hname for hname, hm in members.items() if hm.get("added_by") == target and hm.get("state") != "killed"
    ]
    if m.get("state") == "killed":
        return {"member": target, "already_killed": True, "orphaned_helpers": orphaned_helpers}

    repo_root = pathlib.Path(meta["repo_root"])
    wt_removed = False
    if m.get("workspace_mode") == "worktree" and not keep_worktree and not dry_run:
        wt_path = pathlib.Path(m["cwd"])
        issues = check_worktree_clean(wt_path, repo_root, m.get("branch"))
        if issues and not force:
            raise SystemExit(
                f"Refusing to kill '{target}' and remove worktree ({'; '.join(issues)}). "
                "Commit and merge/cherry-pick first, or pass --force / --keep-worktree."
            )
        if wt_path.exists():
            rm_args = ["git", "worktree", "remove"]
            if force:
                rm_args.append("--force")
            rm_args.append(str(wt_path))
            run_cmd(rm_args, cwd=str(repo_root), check=False)
            wt_removed = not wt_path.exists()

    t_ref = m.get("terminal_addr") or m.get("terminal_name")
    hc_killed = False
    if t_ref and not dry_run:
        hc_json(["kill", t_ref])
        hc_json(["rm", t_ref])
        hc_killed = True

    m["state"] = "killed"
    m["killed_at"] = now_iso()

    # Recompute live orphaned helpers after marking target killed
    orphaned_helpers = [
        hname for hname, hm in members.items() if hm.get("added_by") == target and hm.get("state") != "killed"
    ]
    return {
        "member": target,
        "hc_killed": hc_killed,
        "worktree_removed": wt_removed,
        "orphaned_helpers": orphaned_helpers,
    }


def cmd_kill(args: argparse.Namespace) -> None:
    swarm_dir = resolve_swarm_dir(args.dir)
    actor = args.as_member or "coordinator"
    with swarm_lock(swarm_dir):
        meta = read_json(swarm_dir / "meta.json")
        members = read_json(swarm_dir / "members.json", {})

        # Support killing exact name OR sharded group prefix
        targets = []
        if args.name in members:
            targets = [args.name]
        else:
            targets = [
                mname
                for mname, m in members.items()
                if strip_shard_suffix(mname) == args.name.lower() and m.get("state") != "killed"
            ]
        if not targets:
            raise SystemExit(f"No live member or sharded group matching '{args.name}'.")

        for t in targets:
            if t == "coordinator":
                raise SystemExit("Cannot kill coordinator via swarmctl kill.")
            if actor != "coordinator" and members[t].get("added_by") != actor:
                raise SystemExit(f"Permission denied: '{actor}' can only kill helpers it added.")

        results = []
        for t in targets:
            res = kill_member_record(
                swarm_dir,
                meta,
                members,
                t,
                force=args.force,
                keep_worktree=args.keep_worktree,
                dry_run=args.dry_run,
            )
            results.append(res)
            if args.cascade:
                queue = list(res.get("orphaned_helpers", []))
                seen_orphans = set(queue)
                while queue:
                    orphan = queue.pop(0)
                    ores = kill_member_record(
                        swarm_dir,
                        meta,
                        members,
                        orphan,
                        force=args.force,
                        keep_worktree=args.keep_worktree,
                        dry_run=args.dry_run,
                    )
                    results.append(ores)
                    for sub_orphan in ores.get("orphaned_helpers", []):
                        if sub_orphan not in seen_orphans:
                            seen_orphans.add(sub_orphan)
                            queue.append(sub_orphan)

        meta["updated_at"] = now_iso()
        atomic_write_json(swarm_dir / "members.json", members)
        atomic_write_json(swarm_dir / "meta.json", meta)
        update_global_index(meta, swarm_dir)

    print(json.dumps({"ok": True, "killed": results}, ensure_ascii=False, indent=2))


def cmd_wait(args: argparse.Namespace) -> None:
    swarm_dir = resolve_swarm_dir(args.dir)
    reader = args.as_member
    deadline = time.time() + args.timeout
    since = args.since

    while True:
        members = read_json(swarm_dir / "members.json", {})
        if reader not in members:
            raise SystemExit(f"Unknown member '{reader}'.")
        member = members[reader]
        messages = load_board(swarm_dir)

        matched = []
        for msg in messages:
            if msg.get("control"):
                continue
            if msg.get("seq", 0) <= since:
                continue
            if not message_visible_to(msg, member):
                continue
            if args.mentions_only:
                mentions = msg.get("mentions") or {}
                subs = set(member.get("channels") or [])
                ch_hit = any(
                    is_system_wildcard_member(reader) or c in subs for c in (mentions.get("channels") or [])
                )
                hit = (
                    reader in (mentions.get("members") or [])
                    or bool(mentions.get("all"))
                    or ch_hit
                )
                if not hit:
                    continue
            matched.append(msg)

        if matched:
            print(
                json.dumps(
                    {
                        "reason": "board",
                        "since": since,
                        "last_seq": matched[-1]["seq"],
                        "count": len(matched),
                        "messages": matched[:50],
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            )
            return

        if time.time() >= deadline:
            head = messages[-1]["seq"] if messages else since
            print(json.dumps({"reason": "timeout", "since": since, "head_seq": head, "count": 0}, ensure_ascii=False))
            return
        time.sleep(0.5)


def cmd_plan_set(args: argparse.Namespace) -> None:
    swarm_dir = resolve_swarm_dir(args.dir)
    raw = pathlib.Path(args.file).read_text(encoding="utf-8") if args.file else (args.json_text or sys.stdin.read())
    try:
        plan = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise SystemExit(f"Invalid plan JSON: {exc}")

    if not isinstance(plan, dict) or not isinstance(plan.get("goal"), dict):
        raise SystemExit("plan.json must contain an object 'goal' with 'title' and 'line'.")
    goal = plan["goal"]
    if not goal.get("title") or not goal.get("line"):
        raise SystemExit("plan.json goal must include non-empty 'title' and 'line'.")
    threads = plan.get("threads", [])
    if not isinstance(threads, list) or not (1 <= len(threads) <= 6):
        raise SystemExit("plan.json 'threads' must be a list of 1 to 6 outcome-based threads.")
    tasks = plan.get("tasks", {})
    if not isinstance(tasks, dict):
        raise SystemExit("plan.json 'tasks' must be an object mapping member names to short task descriptions.")

    plan["updated_at"] = now_iso()
    with swarm_lock(swarm_dir):
        atomic_write_json(swarm_dir / "plan.json", plan)
    print(json.dumps({"ok": True, "path": str(swarm_dir / "plan.json")}, ensure_ascii=False))


def validate_refs_list(refs: Any, label: str, errors: List[str]) -> None:
    if not isinstance(refs, list) or not refs:
        errors.append(f"{label} must cite >=1 ref ({{seq}} or {{member}})")
        return
    for ref in refs:
        if not isinstance(ref, dict):
            errors.append(f"{label} ref must be an object: {ref}")
            continue
        has_seq = isinstance(ref.get("seq"), int) and not isinstance(ref.get("seq"), bool) and ref["seq"] >= 1
        has_member = isinstance(ref.get("member"), str) and bool(ref["member"].strip())
        if not (has_seq or has_member):
            errors.append(f"{label} ref must specify positive int 'seq' or non-empty 'member': {ref}")


def cmd_view_set(args: argparse.Namespace) -> None:
    swarm_dir = resolve_swarm_dir(args.dir)
    raw = pathlib.Path(args.file).read_text(encoding="utf-8") if args.file else (args.json_text or sys.stdin.read())
    if len(raw.encode("utf-8")) > 64 * 1024:
        raise SystemExit("view.json exceeds 64 KB limit.")
    try:
        view = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise SystemExit(f"Invalid view JSON: {exc}")
    if not isinstance(view, dict):
        raise SystemExit("view.json root must be an object.")

    errors: List[str] = []

    # Required top-level keys (prevents schema-less custom payloads from passing silently)
    if not isinstance(view.get("as_of_seq"), int) or isinstance(view.get("as_of_seq"), bool) or view["as_of_seq"] < 0:
        errors.append("Missing or invalid required top-level integer 'as_of_seq' (>= 0)")
    if not isinstance(view.get("headline"), str) or not view["headline"].strip():
        errors.append("Missing or invalid required top-level non-empty string 'headline'")
    if not isinstance(view.get("workstreams"), list):
        errors.append("Missing or invalid required top-level array 'workstreams'")
    if not isinstance(view.get("attention"), list):
        errors.append("Missing or invalid required top-level array 'attention'")

    # Optional structured top-level fields validated strictly when present
    if "goal" in view:
        goal = view["goal"]
        if not isinstance(goal, dict) or not isinstance(goal.get("title"), str) or not goal["title"].strip() or not isinstance(goal.get("line"), str) or not goal["line"].strip():
            errors.append("'goal' must be an object with non-empty string 'title' and 'line'")

    if "threads" in view:
        threads = view["threads"]
        if not isinstance(threads, list) or not (1 <= len(threads) <= 6):
            errors.append("'threads' must be an array of 1 to 6 outcome-based thread objects")
        else:
            for th in threads:
                if not isinstance(th, dict):
                    errors.append(f"Thread entry must be an object: {th}")
                    continue
                if not ITEM_ID_RE.match(str(th.get("id", ""))):
                    errors.append(f"Invalid thread id: {th.get('id')}")
                if not isinstance(th.get("title"), str) or not th["title"].strip():
                    errors.append(f"Thread {th.get('id')} must have a non-empty string 'title'")

    if "now" in view:
        now_map = view["now"]
        if not isinstance(now_map, dict) or any(not isinstance(k, str) or not isinstance(v, str) for k, v in now_map.items()):
            errors.append("'now' must be an object mapping member names to short status strings")

    if "feedback_ack" in view and view["feedback_ack"] is not None:
        ack = view["feedback_ack"]
        if (
            not isinstance(ack, dict)
            or not isinstance(ack.get("through_seq"), int)
            or isinstance(ack.get("through_seq"), bool)
            or not isinstance(ack.get("text"), str)
            or not ack["text"].strip()
        ):
            errors.append("'feedback_ack' must be an object with integer 'through_seq' and non-empty string 'text'")

    if "reel" in view and view["reel"] is not None:
        reel = view["reel"]
        frames = reel.get("frames") if isinstance(reel, dict) else None
        if not isinstance(frames, list) or not (2 <= len(frames) <= 24):
            errors.append("'reel.frames' must be an array of 2 to 24 screenshot frame objects")
        else:
            for idx, fr in enumerate(frames):
                if not isinstance(fr, dict):
                    errors.append(f"reel.frames[{idx}] must be an object")
                    continue
                fpath = fr.get("path")
                if not isinstance(fpath, str) or not fpath.startswith("/"):
                    errors.append(f"reel.frames[{idx}].path must be an absolute path: {fpath}")
                if not isinstance(fr.get("seq"), int) or isinstance(fr.get("seq"), bool) or fr["seq"] < 1:
                    errors.append(f"reel.frames[{idx}].seq must be a positive integer")
                if not isinstance(fr.get("caption"), str) or not fr["caption"].strip():
                    errors.append(f"reel.frames[{idx}].caption must be a non-empty string")

    for ws in (view.get("workstreams") if isinstance(view.get("workstreams"), list) else []):
        if not isinstance(ws, dict):
            errors.append(f"Workstream entry must be an object: {ws}")
            continue
        if not ITEM_ID_RE.match(str(ws.get("id", ""))):
            errors.append(f"Invalid workstream id: {ws.get('id')}")
        if ws.get("state") not in VALID_WS_STATES:
            errors.append(f"Invalid workstream state '{ws.get('state')}' on {ws.get('id')}")
        validate_refs_list(ws.get("refs"), f"Workstream {ws.get('id')}", errors)

    for att in (view.get("attention") if isinstance(view.get("attention"), list) else []):
        if not isinstance(att, dict):
            errors.append(f"Attention entry must be an object: {att}")
            continue
        if not ITEM_ID_RE.match(str(att.get("id", ""))):
            errors.append(f"Invalid attention id: {att.get('id')}")
        if att.get("kind") not in VALID_ATT_KINDS:
            errors.append(f"Invalid attention kind '{att.get('kind')}' on {att.get('id')}")
        if att.get("severity") not in VALID_ATT_SEVERITIES:
            errors.append(f"Invalid attention severity '{att.get('severity')}' on {att.get('id')}")
        validate_refs_list(att.get("refs"), f"Attention {att.get('id')}", errors)
        for act in att.get("actions", []) or []:
            if not isinstance(act, dict) or act.get("type") not in VALID_ACTION_TYPES:
                errors.append(f"Invalid action type '{act.get('type') if isinstance(act, dict) else act}' on {att.get('id')}")

    for list_key in ("milestones", "risks"):
        if list_key in view:
            items = view[list_key]
            if not isinstance(items, list):
                errors.append(f"'{list_key}' must be an array")
            else:
                for it in items:
                    if not isinstance(it, dict) or not ITEM_ID_RE.match(str(it.get("id", ""))):
                        errors.append(f"Invalid {list_key} id: {it.get('id') if isinstance(it, dict) else it}")
                    else:
                        validate_refs_list(it.get("refs"), f"{list_key} {it.get('id')}", errors)

    if errors:
        raise SystemExit("view.json validation failed:\n- " + "\n- ".join(errors))

    view.setdefault("version", 1)
    view["updated_at"] = now_iso()
    with swarm_lock(swarm_dir):
        atomic_write_json(swarm_dir / "view.json", view)
    print(json.dumps({"ok": True, "path": str(swarm_dir / "view.json")}, ensure_ascii=False))


def cmd_diagnose(args: argparse.Namespace) -> None:
    """Deterministic 5-category stall diagnosis & dormancy check for Monitor."""
    swarm_dir = resolve_swarm_dir(args.dir)
    st = compute_status(swarm_dir, skip_hc=args.no_hc)
    messages = load_board(swarm_dir)
    non_ctrl = [m for m in messages if not m.get("control")]
    members = st["members"]
    head_seq = st["head_seq"]

    mon_state_path = swarm_dir / "monitor_state.json"
    mon_state = read_json(
        mon_state_path,
        {
            "tick": 0,
            "last_head_seq": -1,
            "last_state_sig": "",
            "quiet_ticks": 0,
            "last_stall_sig": "",
            "last_alert_tick": -999,
            "stall_alert_count": 0,
            "pinged_members": {},
        },
    )
    mon_state["tick"] = int(mon_state.get("tick", 0)) + 1
    tick = mon_state["tick"]

    live_non_monitor = {
        k: v for k, v in members.items() if v["state"] != "killed" and not is_monitor_name(k)
    }
    live_work_members = {k: v for k, v in live_non_monitor.items() if not is_narrator_name(k)}
    working_members = [k for k, v in live_non_monitor.items() if v["state"] == "working"]
    blocked_members = [k for k, v in live_non_monitor.items() if v["state"] in {"blocked", "error"}]

    state_sig = json.dumps({k: v["state"] for k, v in sorted(live_non_monitor.items())}, sort_keys=True)
    changed = (head_seq != mon_state.get("last_head_seq")) or (state_sig != mon_state.get("last_state_sig"))
    mon_state["last_head_seq"] = head_seq
    mon_state["last_state_sig"] = state_sig

    # Check dormancy conditions
    coord_done = st.get("status") == "done" or any(
        m["from"] == "coordinator" and m["text"].strip().startswith("[done]") for m in non_ctrl[-10:]
    )
    only_system_left = len([k for k in live_work_members if k != "coordinator"]) == 0 and head_seq > 0

    if working_members:
        mon_state["quiet_ticks"] = 0
        mon_state["last_stall_sig"] = ""
        mon_state["stall_alert_count"] = 0
        mon_state["pinged_members"] = {}
        if not args.dry_run:
            atomic_write_json(mon_state_path, mon_state)
        print(
            json.dumps(
                {
                    "verdict": "active",
                    "working": working_members,
                    "blocked": blocked_members,
                    "should_post": False,
                    "go_dormant": False,
                    "tick": tick,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return

    if coord_done:
        if not args.dry_run:
            atomic_write_json(mon_state_path, mon_state)
        print(
            json.dumps(
                {"verdict": "dormant", "reason": "coordinator_posted_done", "should_post": False, "go_dormant": True, "tick": tick},
                ensure_ascii=False,
                indent=2,
            )
        )
        return

    if only_system_left and len(live_non_monitor) <= 2:
        if not args.dry_run:
            atomic_write_json(mon_state_path, mon_state)
        print(
            json.dumps(
                {"verdict": "dormant", "reason": "only_monitor_and_narrator_left", "should_post": False, "go_dormant": True, "tick": tick},
                ensure_ascii=False,
                indent=2,
            )
        )
        return

    if changed:
        mon_state["quiet_ticks"] = 0
    else:
        mon_state["quiet_ticks"] = int(mon_state.get("quiet_ticks", 0)) + 1

    # 5-category diagnosis
    coord = members.get("coordinator", {})
    coord_last_read = coord.get("last_read_seq", 0)
    finding: Optional[Dict[str, Any]] = None

    # 0. Blocked / error terminal takes clear priority for coordinator attention
    if blocked_members:
        b = blocked_members[0]
        binfo = live_non_monitor[b]
        finding = {
            "category": "blocked_or_error",
            "target": "coordinator",
            "stall_sig": f"blocked:{b}:{binfo['state']}:{head_seq}",
            "suggested_post": (
                f"@coordinator [stall] {b} is {binfo['state']} "
                f"({binfo.get('blocked_kind') or 'needs attention'}) at head #{head_seq}; inspect with hc read {binfo['terminal_name']}."
            ),
        }

    # 3. Unanswered @mention (check before generic idle)
    if not finding:
        for mname, minfo in live_work_members.items():
            if mname == "coordinator":
                continue
            last_post = minfo.get("last_post_seq", 0)
            unanswered = [
                m
                for m in non_ctrl
                if m["seq"] > last_post
                and m["from"] != mname
                and not is_monitor_name(m["from"])
                and (
                    mname in ((m.get("mentions") or {}).get("members") or [])
                    or bool((m.get("mentions") or {}).get("all"))
                )
            ]
            if unanswered:
                latest_mention = unanswered[-1]
                prev_ping_seq = mon_state.get("pinged_members", {}).get(mname)
                if prev_ping_seq == latest_mention["seq"]:
                    # Already pinged once -> escalate to coordinator
                    finding = {
                        "category": "unanswered_mention_escalated",
                        "target": "coordinator",
                        "stall_sig": f"mention_esc:{mname}:{latest_mention['seq']}",
                        "suggested_post": (
                            f"@coordinator [stall] {mname} still has not answered #{latest_mention['seq']} "
                            f"(since {latest_mention['ts']}) after a stall ping; inspect terminal {minfo['terminal_name']}."
                        ),
                    }
                else:
                    finding = {
                        "category": "unanswered_mention",
                        "target": mname,
                        "mention_seq": latest_mention["seq"],
                        "stall_sig": f"mention:{mname}:{latest_mention['seq']}",
                        "suggested_post": f"@{mname} [stall] #{latest_mention['seq']} (from {latest_mention['from']} at {latest_mention['ts']}) is for you.",
                    }
                break

    # 1. Result went to nobody (posted after coordinator's last_read_seq without @coordinator)
    if not finding:
        unaddressed = [
            m
            for m in non_ctrl
            if m["seq"] > coord_last_read
            and m["from"] != "coordinator"
            and not is_monitor_name(m["from"])
            and "coordinator" not in ((m.get("mentions") or {}).get("members") or [])
        ]
        if unaddressed:
            seqs = ", ".join(f"#{m['seq']} ({m['from']} in #{m['channel']})" for m in unaddressed[-5:])
            since_ts = unaddressed[0]["ts"]
            finding = {
                "category": "unaddressed_result",
                "target": "coordinator",
                "stall_sig": f"unaddr:{unaddressed[-1]['seq']}",
                "suggested_post": f"@coordinator [stall] {seqs} were not addressed to coordinator; everyone has been waiting since {since_ts}.",
            }

    # 2. Coordinator ended turn with unread posts
    if not finding and coord.get("unread", 0) > 0:
        unread_msgs = [m for m in non_ctrl if m["seq"] > coord_last_read and not is_monitor_name(m["from"])]
        if unread_msgs:
            seqs = ", ".join(f"#{m['seq']}" for m in unread_msgs[-5:])
            finding = {
                "category": "coordinator_unread",
                "target": "coordinator",
                "stall_sig": f"coord_unread:{unread_msgs[-1]['seq']}",
                "suggested_post": f"@coordinator [stall] coordinator has unread board posts ({seqs}) since {unread_msgs[0]['ts']}.",
            }

    # 4. Channel or cross-member mutual-wait deadlock chain
    if not finding:
        channels_data = read_json(swarm_dir / "channels.json", {}) or {}
        for cname, cinfo in channels_data.items():
            if cname == "main" or cinfo.get("archived"):
                continue
            ch_members = [
                k
                for k, v in live_work_members.items()
                if k != "coordinator" and cname in (v.get("channels") or [])
            ]
            if not ch_members:
                continue
            ch_msgs = [m for m in non_ctrl if (m.get("channel") or "main") == cname and not is_monitor_name(m["from"])]
            if not ch_msgs:
                continue
            last_ch_msg = ch_msgs[-1]
            if last_ch_msg["seq"] > coord_last_read and "coordinator" not in ((last_ch_msg.get("mentions") or {}).get("members") or []):
                finding = {
                    "category": "deadlock_chain",
                    "target": "coordinator",
                    "stall_sig": f"ch_stall:{cname}:{last_ch_msg['seq']}",
                    "suggested_post": (
                        f"@coordinator [stall] channel #{cname} ({', '.join(ch_members)}) is stalled at "
                        f"#{last_ch_msg['seq']} (since {last_ch_msg['ts']}) with everyone waiting."
                    ),
                }
                break

    # 5. Everyone idle / waiting
    if not finding:
        summary = ", ".join(
            f"{k} (last #{v['last_post_seq']})" for k, v in live_work_members.items() if k != "coordinator"
        ) or "no active workers"
        finding = {
            "category": "all_idle",
            "target": "coordinator",
            "stall_sig": f"all_idle:{head_seq}",
            "suggested_post": f"@coordinator [stall] everyone is waiting at head #{head_seq}: {summary}.",
        }

    # Dormancy after 5 quiet ticks (~15m) if not mid-way through alerting (or already exhausted 3 alerts)
    if mon_state["quiet_ticks"] >= 5 and (mon_state.get("stall_alert_count", 0) == 0 or mon_state.get("stall_alert_count", 0) >= 3):
        if not args.dry_run:
            atomic_write_json(mon_state_path, mon_state)
        print(
            json.dumps(
                {
                    "verdict": "dormant",
                    "reason": "quiet_5_ticks",
                    "quiet_ticks": mon_state["quiet_ticks"],
                    "should_post": False,
                    "go_dormant": True,
                    "tick": tick,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return

    # Anti-spam throttling: same stall signature -> wait >=3 ticks (~10 min), max 3 alerts total
    stall_sig = finding["stall_sig"]
    if stall_sig == mon_state.get("last_stall_sig"):
        ticks_since = tick - int(mon_state.get("last_alert_tick", -999))
        count = int(mon_state.get("stall_alert_count", 0))
        if count >= 3:
            should_post = False
            throttle_reason = "max_3_alerts_reached"
        elif ticks_since < 3:
            should_post = False
            throttle_reason = f"cooldown_{ticks_since}_of_3_ticks"
        else:
            should_post = True
            throttle_reason = None
    else:
        should_post = True
        throttle_reason = None

    if should_post and not args.dry_run:
        if stall_sig == mon_state.get("last_stall_sig"):
            mon_state["stall_alert_count"] = int(mon_state.get("stall_alert_count", 0)) + 1
        else:
            mon_state["last_stall_sig"] = stall_sig
            mon_state["stall_alert_count"] = 1
        mon_state["last_alert_tick"] = tick
        if finding["category"] == "unanswered_mention":
            mon_state.setdefault("pinged_members", {})[finding["target"]] = finding["mention_seq"]
        atomic_write_json(mon_state_path, mon_state)
    elif not args.dry_run:
        atomic_write_json(mon_state_path, mon_state)

    print(
        json.dumps(
            {
                "verdict": "stalled",
                "should_post": should_post,
                "throttle_reason": throttle_reason,
                "go_dormant": False,
                "tick": tick,
                "alert_count": mon_state.get("stall_alert_count", 0),
                "finding": finding,
            },
            ensure_ascii=False,
            indent=2,
        )
    )


def monitor_tick_name(meta: Dict[str, Any]) -> str:
    short_swarm = re.sub(r"[^a-z0-9]", "", meta["id"].split("-")[-1].lower())[:6] or "sw"
    return f"sw-{short_swarm}-tick"[:32]


def find_live_tickers(meta: Dict[str, Any], live_map: Dict[str, Dict[str, Any]]) -> List[Dict[str, Any]]:
    tick_name = monitor_tick_name(meta)
    matched: List[Dict[str, Any]] = []
    seen = set()
    for t in live_map.values():
        addr = t.get("address")
        if not addr or addr in seen or t.get("state") != "live":
            continue
        seen.add(addr)
        labels = t.get("labels")
        if isinstance(labels, dict) and labels:
            if labels.get("swarm.id") == meta["id"] and labels.get("swarm.role") == "monitor-tick":
                matched.append(t)
            continue
        if t.get("name") == tick_name:
            # Real `hc ls` omits `labels`; verify via `hc get` when available to avoid short-id collisions
            ok_get, detail, _ = hc_json(["get", addr], timeout=15)
            if ok_get and isinstance(detail, dict) and isinstance(detail.get("labels"), dict):
                dlabels = detail["labels"]
                if dlabels.get("swarm.id") == meta["id"] and dlabels.get("swarm.role") == "monitor-tick":
                    matched.append(t)
            else:
                matched.append(t)
    return matched


def cmd_monitor_start(args: argparse.Namespace) -> None:
    swarm_dir = resolve_swarm_dir(args.dir)
    meta = read_json(swarm_dir / "meta.json")
    members = read_json(swarm_dir / "members.json", {})
    mon_name = args.as_member
    if mon_name not in members:
        raise SystemExit(f"Unknown monitor member '{mon_name}'.")
    mon_term = members[mon_name].get("terminal_addr") or members[mon_name].get("terminal_name")
    if not mon_term:
        raise SystemExit(f"Monitor member '{mon_name}' has no hc terminal.")

    ok, live_map, _ = hc_live_terminals()
    if ok:
        existing = find_live_tickers(meta, live_map)
        if existing:
            print(json.dumps({"ok": True, "already_running": True, "ticker_terminal": existing[0].get("address")}))
            return

    tick_name = monitor_tick_name(meta)
    script_path = pathlib.Path(__file__).resolve()
    ok_run, res, err = hc_json(
        [
            "run",
            "--bg",
            "--json",
            "--no-notify",
            "--rm",
            "--name",
            tick_name,
            "--parent",
            mon_term,
            "--label",
            f"swarm.id={meta['id']}",
            "--label",
            "swarm.role=monitor-tick",
            "--",
            "python3",
            str(script_path),
            "_tick-loop",
            "--dir",
            str(swarm_dir),
            "--monitor",
            mon_term,
            "--interval",
            str(args.interval),
        ]
    )
    if not ok_run:
        raise SystemExit(f"Failed to start monitor ticker: {err}")
    with swarm_lock(swarm_dir):
        ms = read_json(swarm_dir / "monitor_state.json", {}) or {}
        ms["dormant"] = False
        atomic_write_json(swarm_dir / "monitor_state.json", ms)
    print(json.dumps({"ok": True, "ticker_terminal": res.get("address") if isinstance(res, dict) else tick_name}))


def cmd_monitor_stop(args: argparse.Namespace) -> None:
    swarm_dir = resolve_swarm_dir(args.dir)
    meta = read_json(swarm_dir / "meta.json")
    ok, live_map, _ = hc_live_terminals()
    stopped = []
    if ok:
        for t in find_live_tickers(meta, live_map):
            addr = t.get("address")
            if not addr:
                continue
            hc_json(["kill", addr])
            hc_json(["rm", addr])
            stopped.append(addr)
    with swarm_lock(swarm_dir):
        ms = read_json(swarm_dir / "monitor_state.json", {}) or {}
        ms["dormant"] = True
        atomic_write_json(swarm_dir / "monitor_state.json", ms)
    print(json.dumps({"ok": True, "stopped": stopped, "dormant": True}))


def cmd_tick_loop(args: argparse.Namespace) -> None:
    swarm_dir = resolve_swarm_dir(args.dir)
    interval = max(10, int(args.interval))
    mon_term = args.monitor
    while True:
        time.sleep(interval)
        meta = read_json(swarm_dir / "meta.json", {})
        if not meta or meta.get("status") == "done":
            return
        ok, live_map, _ = hc_live_terminals()
        if not ok:
            continue
        term = live_map.get(mon_term)
        if not term or term.get("state") != "live":
            return
        info = extract_hc_status(term)
        if info["hc_status"] in {"working", "blocked"}:
            continue
        hc_json(["send", mon_term, f"[monitor] tick: check swarm {meta['id']} for a stall"])


def cmd_board_open(args: argparse.Namespace) -> None:
    swarm_dir = resolve_swarm_dir(args.dir)
    meta = read_json(swarm_dir / "meta.json", {})
    title = meta.get("title") or meta.get("id") or "Swarm"
    props_json = json.dumps({"swarm_dir": str(swarm_dir)})

    if args.mode == "overlay":
        cmd = [herdr_app_bin(), "do", "mod.open", "--name", "swarm-board"]
    elif args.mode == "split":
        cmd = [herdr_app_bin(), "do", "pane.split", "--direction", "right", "--mod", "swarm-board", "--props", props_json]
    else:
        cmd = [
            herdr_app_bin(),
            "do",
            "tab.new",
            "--name",
            f"Swarm: {title[:28]}",
            "--mod",
            "swarm-board",
            "--props",
            props_json,
            "--focus",
            "true" if args.focus else "false",
        ]

    try:
        proc = run_cmd(cmd, timeout=15)
        if proc.returncode == 0:
            print(json.dumps({"ok": True, "command": " ".join(cmd), "output": proc.stdout.strip()}, ensure_ascii=False))
            return
        err = proc.stderr.strip() or proc.stdout.strip()
    except FileNotFoundError:
        err = "herdr-app not found in PATH"

    print(
        json.dumps(
            {
                "ok": False,
                "error": err,
                "fallback": f"python3 {pathlib.Path(__file__).resolve()} watch --dir {swarm_dir}",
            },
            ensure_ascii=False,
        )
    )


def cmd_watch(args: argparse.Namespace) -> None:
    """Lightweight ANSI terminal live view fallback when herdr-app window isn't used."""
    swarm_dir = resolve_swarm_dir(args.dir)
    try:
        while True:
            st = compute_status(swarm_dir, skip_hc=args.no_hc)
            msgs = [m for m in load_board(swarm_dir) if not m.get("control")][-15:]
            plan = read_json(swarm_dir / "plan.json")
            view = read_json(swarm_dir / "view.json")
            sys.stdout.write("\033[2J\033[H")
            sys.stdout.write(f"=== HERDR SWARM: {st['title']} ({st['swarm_id']}) [{st['status']}] head=#{st['head_seq']} ===\n")
            goal = (view or {}).get("goal") or (plan or {}).get("goal")
            if goal:
                sys.stdout.write(f"Goal: {goal.get('title', '')} — {goal.get('line', '')}\n")
            sys.stdout.write("\nMembers:\n")
            for mname, info in st["members"].items():
                wt = f" [{info['branch']}]" if info.get("branch") else ""
                sys.stdout.write(
                    f"  {mname:16s} {info['role']:11s} {info['state']:8s} read=#{info['last_read_seq']:<4d} post=#{info['last_post_seq']:<4d}{wt}\n"
                )
            sys.stdout.write("\nRecent Board Posts:\n")
            for m in msgs:
                preview = " ".join(m["text"].split())
                if len(preview) > 110:
                    preview = preview[:107] + "..."
                sys.stdout.write(f"  #{m['seq']:<3d} ({m['channel']}) {m['from']}: {preview}\n")
            sys.stdout.flush()
            if args.once:
                return
            time.sleep(max(1.0, args.interval))
    except KeyboardInterrupt:
        return


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="swarmctl", description="herdr-swarm orchestration & board engine")
    sub = p.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("init", help="Initialize a new swarm board")
    sp.add_argument("--title", required=True, help="Short swarm title")
    sp.add_argument("--repo", default=None, help="Repository or workspace root")
    sp.add_argument("--dir", default=None, help="Explicit swarm state directory")
    sp.add_argument("--id", default=None, help="Explicit swarm ID")
    sp.add_argument("--coordinator-terminal", default=None, help="Coordinator hc terminal address (default: $HC_TERMINAL_ID)")
    sp.add_argument("--overview-mode", choices=["pane", "narrator"], default="pane")
    sp.set_defaults(func=cmd_init)

    sp = sub.add_parser("title", help="Rename the swarm")
    sp.add_argument("--dir", default=None)
    sp.add_argument("title")
    sp.set_defaults(func=cmd_title)

    sp = sub.add_parser("channel", help="Manage board channels")
    sp.add_argument("--dir", default=None)
    sp.add_argument("--as", dest="as_member", default="coordinator")
    sp.add_argument("op", choices=["create", "list", "subscribe", "unsubscribe", "archive"])
    sp.add_argument("--channel", default=None)
    sp.add_argument("--topic", default="")
    sp.add_argument("--member", default=None)
    sp.set_defaults(func=cmd_channel)

    sp = sub.add_parser("add", help="Add one or more swarm members via Herdr templates")
    sp.add_argument("--dir", default=None)
    sp.add_argument("--as", dest="as_member", default="coordinator")
    sp.add_argument("--name", required=True, help="Member name (or prefix when --count/--task is set)")
    sp.add_argument("--role", choices=list(ROLE_TEMPLATES.keys()), default="worker")
    sp.add_argument("--template", default=None, help="Override Herdr template name")
    sp.add_argument("--brief", required=True, help="Self-contained public brief posted on the board")
    sp.add_argument("--workspace", choices=["inherit", "worktree"], default="inherit")
    sp.add_argument("--cwd", default=None, help="Explicit cwd when workspace=inherit")
    sp.add_argument("--base-ref", default="HEAD", help="Git ref for new worktree branch")
    sp.add_argument("--channels", default="", help="Comma-separated initial channels")
    sp.add_argument("--count", type=int, default=1, help="Spawn N homogeneous copies (<name>-1..N)")
    sp.add_argument("--task", dest="tasks", action="append", default=None, help="Repeatable slice task (<name>-1..K)")
    sp.add_argument("--space", default=None, help="Optional herdr.space label to show in Herdr window")
    sp.add_argument("--tab", default=None, help="Optional herdr.tab label")
    sp.add_argument("--dry-run", action="store_true", help="Record member and brief without calling hc run")
    sp.set_defaults(func=cmd_add)

    sp = sub.add_parser("post", help="Post a message to the board and wake @mentioned members")
    sp.add_argument("--dir", default=None)
    sp.add_argument("--as", dest="as_member", required=True)
    sp.add_argument("--channel", default=None)
    sp.add_argument("--no-wake", action="store_true", help="Do not dispatch hc send wakeups")
    sp.add_argument("text", nargs="?", default=None)
    sp.set_defaults(func=cmd_post)

    sp = sub.add_parser("read", help="Read board messages visible to a member")
    sp.add_argument("--dir", default=None)
    sp.add_argument("--as", dest="as_member", required=True)
    sp.add_argument("--since", type=int, default=None)
    sp.add_argument("--limit", type=int, default=200)
    sp.add_argument("--channel", default=None, help="Explicit channel name or '*'")
    sp.add_argument("--include-control", action="store_true")
    sp.add_argument("--no-cursor", dest="update_cursor", action="store_false", default=True)
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_read)

    sp = sub.add_parser("status", help="Show roster status joined with live hc OSC 7501 states")
    sp.add_argument("--dir", default=None)
    sp.add_argument("--no-hc", action="store_true", help="Skip querying hc ls")
    sp.add_argument("--json", action="store_true")
    sp.set_defaults(func=cmd_status)

    sp = sub.add_parser("kill", help="Permanently terminate a member (or sharded prefix) and clean up")
    sp.add_argument("--dir", default=None)
    sp.add_argument("--as", dest="as_member", default="coordinator")
    sp.add_argument("--name", required=True)
    sp.add_argument("--force", action="store_true", help="Force worktree removal even if uncommitted/unmerged")
    sp.add_argument("--keep-worktree", action="store_true", help="Keep the git worktree on disk")
    sp.add_argument("--cascade", action="store_true", help="Also kill live helpers spawned by this member")
    sp.add_argument("--dry-run", action="store_true")
    sp.set_defaults(func=cmd_kill)

    sp = sub.add_parser("wait", help="Sleep until a matching board message arrives")
    sp.add_argument("--dir", default=None)
    sp.add_argument("--as", dest="as_member", required=True)
    sp.add_argument("--since", type=int, required=True)
    sp.add_argument("--all", dest="mentions_only", action="store_false", default=True)
    sp.add_argument("--timeout", type=int, default=180)
    sp.set_defaults(func=cmd_wait)

    sp = sub.add_parser("plan-set", help="Validate and atomically write plan.json (swarm_pane mode)")
    sp.add_argument("--dir", default=None)
    sp.add_argument("--file", default=None)
    sp.add_argument("--json", dest="json_text", default=None)
    sp.set_defaults(func=cmd_plan_set)

    sp = sub.add_parser("view-set", help="Validate and atomically write view.json (swarm_narrator mode)")
    sp.add_argument("--dir", default=None)
    sp.add_argument("--file", default=None)
    sp.add_argument("--json", dest="json_text", default=None)
    sp.set_defaults(func=cmd_view_set)

    sp = sub.add_parser("diagnose", help="Run 5-category stall diagnosis & dormancy check for Monitor")
    sp.add_argument("--dir", default=None)
    sp.add_argument("--no-hc", action="store_true")
    sp.add_argument("--dry-run", action="store_true", help="Do not persist monitor_state.json updates")
    sp.set_defaults(func=cmd_diagnose)

    sp = sub.add_parser("monitor-start", help="Start background 3-min hc ticker for Monitor (idempotent)")
    sp.add_argument("--dir", default=None)
    sp.add_argument("--as", dest="as_member", default="monitor")
    sp.add_argument("--interval", type=int, default=180)
    sp.set_defaults(func=cmd_monitor_start)

    sp = sub.add_parser("monitor-stop", help="Stop Monitor's background hc ticker (for dormancy)")
    sp.add_argument("--dir", default=None)
    sp.set_defaults(func=cmd_monitor_stop)

    sp = sub.add_parser("_tick-loop", help=argparse.SUPPRESS)
    sp.add_argument("--dir", required=True)
    sp.add_argument("--monitor", required=True)
    sp.add_argument("--interval", type=int, default=180)
    sp.set_defaults(func=cmd_tick_loop)

    sp = sub.add_parser("board-open", help="Open the native swarm-board mod in Herdr app")
    sp.add_argument("--dir", default=None)
    sp.add_argument("--mode", choices=["tab", "split", "overlay"], default="tab")
    sp.add_argument("--focus", action="store_true", default=False)
    sp.set_defaults(func=cmd_board_open)

    sp = sub.add_parser("watch", help="Live ANSI terminal view of the swarm board")
    sp.add_argument("--dir", default=None)
    sp.add_argument("--interval", type=float, default=2.0)
    sp.add_argument("--once", action="store_true")
    sp.add_argument("--no-hc", action="store_true")
    sp.set_defaults(func=cmd_watch)

    return p


def main(argv: Optional[Sequence[str]] = None) -> None:
    parser = build_parser()
    args = parser.parse_args(argv)
    args.func(args)


if __name__ == "__main__":
    main()
