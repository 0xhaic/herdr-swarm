// Native Herdr GPUI Mod for herdr-swarm, modeled on the Antigravity App Swarm UI.
// Views: [Overview (when plan.json/view.json exists)], Board, Members, Graph (+ optional Raw).
// Read-only viewer over ~/.local/share/herdr-swarm + live Herdr terminal OSC 7501 state.

import { View, div, svg, PathBuilder } from "gpui-kit";
import {
  v_flex,
  h_flex,
  InputState,
  Input,
  SliderState,
  Slider,
  SliderTrack,
  SliderIndicator,
  SliderThumb,
  ScrollHandle,
  Scrollbar,
  TextView,
  Popover,
} from "gpui-base";
import {
  home,
  terminals,
  panes,
  spaces,
  focused,
  run,
  theme,
  settings,
  props,
  closeOverlay,
  readTextFile,
  watchFolder,
  checking,
  window as herdrWindow,
  nextCommand,
} from "herdr";

const ICON_BASE = "mods/swarm-board/icons";

const ROLE_ORDER = {
  coordinator: 0,
  worker: 1,
  verifier: 2,
  helper: 3,
  monitor: 4,
  narrator: 5,
};

const MEMBER_HUES = [12, 150, 262, 330, 196, 228, 96, 28, 290, 175, 350, 60];
const SPEED_OPTIONS = [0.5, 1, 2, 4, 8];
const PACING_OPTIONS = [
  { id: "even", label: "Even pacing" },
  { id: "real", label: "Real-time gaps" },
];
const ROLE_WORKER_RE = /^(?:narrator|monitor)(?:-\d+)?$/i;
const FEED_PAGE_SIZE = 150;

function iconSvg(name, size, color) {
  return svg(`${ICON_BASE}/${name}.svg`).size(size).flex_none().text_color(color);
}

function withAlpha(hex, aa) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return "#888888" + aa;
  const base = hex.length >= 7 ? hex.slice(0, 7) : hex;
  return base + aa;
}

function hsl2hex(h, s, l) {
  h = ((h % 360) + 360) % 360;
  s /= 100;
  l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return (
    "#" +
    [f(0), f(8), f(4)]
      .map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, "0"))
      .join("")
  );
}

function hashName(s) {
  let a = 7;
  for (let i = 0; i < s.length; i++) {
    a = ((a * 31 + s.charCodeAt(i)) >>> 0);
  }
  return a;
}

function hueOf(name) {
  if (name === "coordinator") return 46;
  return MEMBER_HUES[hashName(String(name || "")) % MEMBER_HUES.length];
}

function memberAccent(name) {
  return hsl2hex(hueOf(name), 78, 60);
}

function parseJsonSafe(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function parseJsonlSafe(raw) {
  if (!raw) return [];
  const out = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // Ignore partial trailing line during concurrent append
    }
  }
  return out;
}

function parseIsoMs(iso) {
  if (typeof iso === "number" && Number.isFinite(iso)) return iso;
  if (!iso || typeof iso !== "string") return NaN;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : NaN;
}

function fmtClock(ms) {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  let h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, "0");
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  if (sameDay) return `${h}:${m} ${ampm}`;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${months[d.getMonth()]} ${d.getDate()}, ${h}:${m} ${ampm}`;
}

function fmtDur(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

function normPath(p) {
  if (!p || typeof p !== "string") return "";
  const s = p.trim().replace(/\/+$/, "");
  return s || (p.startsWith("/") ? "/" : "");
}

function repoBasename(p) {
  const n = normPath(p);
  if (!n || n === "/") return "";
  const idx = n.lastIndexOf("/");
  return idx >= 0 ? n.slice(idx + 1) : n;
}

function cwdMatchesSwarm(cwd, sw) {
  const c = normPath(cwd);
  const repo = normPath(sw?.repo_root);
  if (!c || !repo) return false;
  if (c === repo || c.startsWith(`${repo}/`)) return true;
  const name = repoBasename(repo);
  if (name && (c.includes(`/${name}/swarm-`) || c.includes(`/worktrees/${name}/`) || c.endsWith(`/worktrees/${name}`))) {
    return true;
  }
  return false;
}

function fmtShortAge(iso) {
  const ms = parseIsoMs(iso);
  if (!Number.isFinite(ms)) return "";
  const diff = Math.max(0, Date.now() - ms);
  const min = Math.floor(diff / 60000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

function isControl(m) {
  return Boolean(m?.control && typeof m.control === "object");
}

function isRoleWorker(memberOrName, membersMap) {
  const m = typeof memberOrName === "string" ? membersMap?.[memberOrName] : memberOrName;
  const name = typeof memberOrName === "string" ? memberOrName : memberOrName?.name || "";
  if (m && (m.role === "monitor" || m.role === "narrator")) return true;
  return ROLE_WORKER_RE.test(String(name));
}

function stripLeadingMentions(text) {
  const t = String(text || "");
  const rest = t.replace(/^(\s*@#?[A-Za-z0-9_.-]+[,:]?)+\s*/, "");
  return rest || t;
}

function collapseRecipientGroups(names, memberNames) {
  if (!names.length) return names;
  const set = new Set(names);
  const groups = new Map();
  for (const name of memberNames) {
    const match = name.match(/^(.+)-\d+$/);
    if (!match) continue;
    const prefix = match[1];
    if (!groups.has(prefix)) groups.set(prefix, []);
    groups.get(prefix).push(name);
  }
  const collapsed = new Set();
  const out = [];
  for (const n of names) {
    const match = n.match(/^(.+)-\d+$/);
    const prefix = match?.[1];
    const group = prefix ? groups.get(prefix) : null;
    if (group && group.length >= 2 && group.every((g) => set.has(g))) {
      if (!collapsed.has(prefix)) {
        collapsed.add(prefix);
        out.push(prefix);
      }
    } else {
      out.push(n);
    }
  }
  return out;
}

function formatRecipients(msg, memberNames) {
  const mentions = msg?.mentions || {};
  const rawMembers = (Array.isArray(mentions.members) ? mentions.members : []).filter((n) => n !== msg.from);
  const names = collapseRecipientGroups(rawMembers, memberNames);
  const parts = names.map((n) => `@${n}`);
  for (const c of Array.isArray(mentions.channels) ? mentions.channels : []) {
    parts.push(`@#${c}`);
  }
  if (mentions.all) parts.push("@all");
  return parts;
}

function targetsOf(msg, expandAll, membersObj) {
  const sender = msg.from;
  if (isRoleWorker(sender, membersObj)) {
    return { direct: new Set(), viaAll: new Set() };
  }
  const mentions = msg.mentions || {};
  const direct = new Set();
  for (const n of mentions.members || []) {
    if (n !== sender && !isRoleWorker(n, membersObj)) direct.add(n);
  }
  for (const ch of mentions.channels || []) {
    for (const [mname, m] of Object.entries(membersObj || {})) {
      if (mname === sender || isRoleWorker(m, membersObj) || m.state === "killed") continue;
      if (ch === "main" || (m.channels || []).includes(ch) || (m.channels || []).includes("*")) {
        direct.add(mname);
      }
    }
  }
  const viaAll = new Set();
  if (mentions.all && expandAll) {
    for (const [mname, m] of Object.entries(membersObj || {})) {
      if (mname === sender || direct.has(mname) || isRoleWorker(m, membersObj)) continue;
      viaAll.add(mname);
    }
  }
  return { direct, viaAll };
}

function cleanSnippet(text, maxLen = 140) {
  const s = stripLeadingMentions(String(text || ""))
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/^\s*(?:[-*]|#+|\d+\.)\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
}

function cleanTermTitle(term) {
  const raw = String(term?.title || "");
  if (!raw) return "";
  const stripped = raw.replace(/^[^\p{L}\p{N}~/]+/u, "").trim();
  if (!stripped || /^[~/]|^[A-Za-z]:\\/.test(stripped)) return "";
  if (stripped === term?.address || stripped === term?.name) return "";
  const prog = (term?.program?.name || "").toLowerCase();
  if (stripped.toLowerCase() === prog || stripped.toLowerCase() === (term?.program?.key || "").toLowerCase()) return "";
  return stripped;
}

function joinLiveState(member, termMap) {
  if (member.state === "killed") {
    return { state: "killed", hcStatus: null, term: null, blockedKind: null, activity: null };
  }
  const term =
    (member.terminal_addr && termMap.get(member.terminal_addr)) ||
    (member.terminal_name && termMap.get(member.terminal_name)) ||
    null;
  if (!term || term.state !== "live") {
    if (member.role === "coordinator" && !member.terminal_addr && !member.terminal_name) {
      return { state: "waiting", hcStatus: "idle", term: null, blockedKind: null, activity: null };
    }
    return { state: "stopped", hcStatus: null, term, blockedKind: null, activity: null };
  }
  const st = term.status ?? null;
  const blockedKind = term.report?.kind ?? null;
  const reportMsg = typeof term.report?.msg === "string" && term.report.msg.trim() ? term.report.msg.trim() : null;
  const titleHint = cleanTermTitle(term);
  const activity = reportMsg || titleHint || null;
  if (st === "working") return { state: "working", hcStatus: st, term, blockedKind, activity };
  if (st === "blocked") return { state: "blocked", hcStatus: st, term, blockedKind, activity };
  if (st === "error") return { state: "error", hcStatus: st, term, blockedKind, activity };
  return { state: "waiting", hcStatus: st ?? "idle", term, blockedKind, activity };
}

function shortWorkspace(cwd, branch) {
  if (branch) return `worktree · ${branch}`;
  if (!cwd) return "";
  const norm = String(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
  const segs = norm.split("/").filter(Boolean);
  if (segs.length <= 2) return norm;
  return `…/${segs.slice(-2).join("/")}`;
}

function charVisualCols(ch) {
  const cp = ch.codePointAt(0) || 0;
  if (cp > 0x2e7f) return 1.85;
  if (ch >= "A" && ch <= "Z") return 1.1;
  return 1.0;
}

function visualColsOf(str) {
  let w = 0;
  for (const ch of str) w += charVisualCols(ch);
  return w;
}

function balanceInlineMarkdown(s) {
  let out = s.trimEnd();
  // Strip trailing dangling inline code/bold markers left open by slicing
  const ticks = (out.match(/`/g) || []).length;
  if (ticks % 2 === 1) {
    const last = out.lastIndexOf("`");
    out = last >= out.length - 12 ? out.slice(0, last).trimEnd() : out + "`";
  }
  const bolds = (out.match(/\*\*/g) || []).length;
  if (bolds % 2 === 1) {
    const last = out.lastIndexOf("**");
    out = last >= out.length - 12 ? out.slice(0, last).trimEnd() : out + "**";
  }
  return out;
}

function sliceToVisualCols(str, budget) {
  const chars = Array.from(str);
  let w = 0;
  let cut = chars.length;
  const limit = Math.max(8, budget - 2);
  for (let i = 0; i < chars.length; i++) {
    const cw = charVisualCols(chars[i]);
    if (w + cw > limit) {
      cut = i;
      break;
    }
    w += cw;
  }
  if (cut >= chars.length) return str;
  let sliced = chars.slice(0, cut).join("");
  // Avoid chopping mid-ASCII-word when a nearby break exists
  if (cut > 0 && /[A-Za-z0-9_-]/.test(chars[cut - 1]) && /[A-Za-z0-9_-]/.test(chars[cut])) {
    const back = sliced.replace(/[A-Za-z0-9_-]{1,14}$/, "");
    if (back.trim().length > 0) sliced = back;
  }
  return balanceInlineMarkdown(sliced).replace(/[，、,;:\s]+$/, "") + "…";
}

function clampPostText(text, maxLines = 2, lineCols = 86) {
  const rawLines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const contentLines = [];
  let hadFence = false;
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("```")) {
      hadFence = true;
      continue;
    }
    if (!trimmed) continue;
    const clean = trimmed
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s+/, "")
      .replace(/^[-*+]\s+/, "• ");
    contentLines.push(clean);
  }
  if (!contentLines.length) return { text: "", clamped: false };

  const out = [];
  let linesLeft = maxLines;
  let clamped = hadFence;
  for (let i = 0; i < contentLines.length; i++) {
    const line = contentLines[i];
    const cols = visualColsOf(line);
    const needed = Math.max(1, Math.ceil(cols / lineCols));
    const hasMore = i < contentLines.length - 1;

    if (needed <= linesLeft) {
      if (hasMore && linesLeft - needed === 0) {
        const cap = linesLeft === 1 ? lineCols - 2 : Math.floor(linesLeft * lineCols * 0.92);
        out.push(cols > cap ? sliceToVisualCols(line, cap) : balanceInlineMarkdown(line) + "…");
        clamped = true;
        break;
      }
      out.push(line);
      linesLeft -= needed;
      if (linesLeft <= 0) {
        if (hasMore) clamped = true;
        break;
      }
    } else {
      const cap = linesLeft === 1 ? lineCols - 2 : Math.floor(linesLeft * lineCols * 0.92);
      out.push(sliceToVisualCols(line, cap));
      clamped = true;
      break;
    }
  }
  return { text: out.join("  \n"), clamped };
}

function linkifyMarkdown(src) {
  // Turn bare #seq citations outside code blocks / inline backticks into clickable swarm-seq:// links.
  const lines = String(src || "").split("\n");
  let inFence = false;
  const out = [];
  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    const segs = line.split(/(`[^`]*`)/g);
    const rewritten = segs
      .map((seg, i) => {
        if (i % 2 === 1) return seg;
        return seg.replace(/(^|[^A-Za-z0-9_&#/\[-])#([1-9]\d{0,7})(?![A-Za-z0-9_-])/g, "$1[`#$2`](swarm-seq://$2)");
      })
      .join("");
    out.push(rewritten);
  }
  return out.join("\n");
}

// ---------- Graph geometry (direct port of AGY App app.js) ----------

function pillWidth(id, maxW) {
  const full = Math.max(76, 36 + Math.ceil(String(id).length * 7.2));
  return id === "coordinator" ? full : Math.min(maxW, full);
}

function layoutGraphNodes(nodes, width) {
  const nodeH = 28;
  if (nodes.length === 0) return { pos: new Map(), height: 180 };
  if (nodes.length <= 16) {
    const pos = new Map();
    const n = nodes.length;
    const w = Math.min(162, Math.max(112, width / Math.max(4, Math.ceil(n / 2) + 1) - 10));
    const rx = Math.max(64, width / 2 - w / 2 - 18);
    const ry = n <= 2 ? 64 : Math.min(200, Math.max(108, n * 24));
    const cx = width / 2;
    const cy = ry + nodeH / 2 + 24;
    nodes.forEach((node, i) => {
      const a = -Math.PI / 2 + (2 * Math.PI * i) / n;
      pos.set(node.id, {
        x: cx + rx * Math.cos(a),
        y: cy + ry * Math.sin(a),
        w: pillWidth(node.id, w),
        h: nodeH,
      });
    });
    return { pos, height: Math.ceil(cy + ry + nodeH / 2 + 24) };
  }
  const rows = new Map();
  for (const n of nodes) {
    if (!rows.has(n.row)) rows.set(n.row, []);
    rows.get(n.row).push(n);
  }
  const pos = new Map();
  const minNodeW = 114;
  const lineH = 64;
  const rowGap = 40;
  const perLine = Math.max(1, Math.floor(width / (minNodeW + 12)));
  let y = 32;
  for (const [, list] of [...rows.entries()].sort((a, b) => a[0] - b[0])) {
    for (let i = 0; i < list.length; i += perLine) {
      const line = list.slice(i, i + perLine);
      const gap = width / (line.length + 1);
      const w = Math.min(158, Math.max(minNodeW, gap - 12));
      line.forEach((n, j) => {
        pos.set(n.id, {
          x: gap * (j + 1),
          y: y + (line.length > 3 && j % 2 ? 14 : 0),
          w: pillWidth(n.id, Math.min(w, gap - 8)),
          h: nodeH,
        });
      });
      y += lineH;
    }
    y += rowGap;
  }
  return { pos, height: Math.ceil(y - rowGap + 20) };
}

function edgeGeom(a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const bend = 24;
  const mx = (a.x + b.x) / 2 + nx * bend;
  const my = (a.y + b.y) / 2 + ny * bend;

  const trim = (p, q) => {
    const tx = q.x - p.x;
    const ty = q.y - p.y;
    const l = Math.hypot(tx, ty) || 1;
    const ux = tx / l;
    const uy = ty / l;
    const toBorder = Math.min(
      ux ? p.w / 2 / Math.abs(ux) : Infinity,
      uy ? p.h / 2 / Math.abs(uy) : Infinity
    );
    const t = Math.min(0.45 * l, toBorder + 5);
    return { x: p.x + ux * t, y: p.y + uy * t };
  };
  const start = trim(a, { x: mx, y: my });
  const end = trim(b, { x: mx, y: my });
  // True midpoint on quadratic Bezier B(0.5)
  const labelX = 0.25 * start.x + 0.5 * mx + 0.25 * end.x;
  const labelY = 0.25 * start.y + 0.5 * my + 0.25 * end.y;
  return { start, mx, my, end, labelX, labelY };
}

function roundedRectPath(pb, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  pb.move_to(x + rad, y);
  pb.line_to(x + w - rad, y);
  pb.arc_to(rad, rad, 0, false, true, x + w, y + rad);
  pb.line_to(x + w, y + h - rad);
  pb.arc_to(rad, rad, 0, false, true, x + w - rad, y + h);
  pb.line_to(x + rad, y + h);
  pb.arc_to(rad, rad, 0, false, true, x, y + h - rad);
  pb.line_to(x, y + rad);
  pb.arc_to(rad, rad, 0, false, true, x + rad, y);
  pb.close();
  return pb;
}

function arrowHeadPoints(end, ctrl) {
  const ang = Math.atan2(end.y - ctrl.y, end.x - ctrl.x);
  const cos = Math.cos(ang);
  const sin = Math.sin(ang);
  const rot = (lx, ly) => [end.x + lx * cos - ly * sin, end.y + lx * sin + ly * cos];
  return [rot(-7.2, -3.5), rot(0.8, 0), rot(-7.2, 3.5), rot(-5.5, 0)];
}

export default class SwarmBoard extends View {
  init(initialProps, cx) {
    this.handle = cx.focus_handle();
    this.swarmRoot = `${home()}/.local/share/herdr-swarm`;
    this.explicitDir = initialProps?.swarm_dir ?? null;
    this.asMember = initialProps?.as_member ?? "coordinator";

    // Tabs & navigation
    const initTab = initialProps?.tab;
    this.activeTab = ["overview", "board", "members", "graph", "raw"].includes(initTab) ? initTab : "board";
    this.tabChosen = Boolean(initTab);
    this.showRawTab = initTab === "raw";
    this.rawKind = "members";
    this.rawCopied = false;
    this.swarmPickerOpen = false;
    this.feedSeqToIndex = new Map();
    this.feedTotalItems = 0;

    // Board tab state
    this.boardWidth = 760;
    this.boardQuery = "";
    this.filtersOpen = false;
    this.fromFilter = "";
    this.toFilter = "";
    this.channelFilter = "";
    this.hiddenAgents = new Set();
    this.followMode = true;
    this.expandedSeqs = new Set();
    this.targetSeq = null;
    this.targetTimer = null;
    this.fromPopoverOpen = false;
    this.toPopoverOpen = false;
    this.chPopoverOpen = false;
    this.feedLimit = FEED_PAGE_SIZE;
    this.feedScroll = ScrollHandle.new();
    this.lastFeedHead = 0;

    // Members tab state
    this.memberQuery = "";
    this.showRetired = false;
    this.showObservers = false;

    // Overview tab state
    this.overviewWho = null;
    this.overviewDoneOpen = false;
    this.threadCollapsedOverrides = new Map();

    // Graph & replay state
    this.graphWidth = 680;
    this.replayIdx = null; // null = Live
    this.replayPlaying = false;
    this.replayTimer = null;
    this.replayTask = null;
    this.replayRunId = 0;
    this.lastSyncedSliderVal = 1000;
    this.hideInactive = false;
    this.expandAll = false;
    this.replayPacing = "even";
    this.replaySpeed = 1;
    this.pacingPopoverOpen = false;
    this.speedPopoverOpen = false;
    this.syncingSlider = false;

    // Inputs & slider
    this.typingInput = false;
    this.boardSearchInput = InputState.new({ placeholder: "Search" });
    this.boardSearchInput.on("change", (_e, cx) => {
      this.boardQuery = this.boardSearchInput.value();
      cx.notify();
    });
    this.boardSearchInput.on("focus", (_e, cx) => {
      this.typingInput = true;
      cx.notify();
    });
    this.boardSearchInput.on("blur", (_e, cx) => {
      this.typingInput = false;
      cx.notify();
    });

    this.memberSearchInput = InputState.new({ placeholder: "Search members" });
    this.memberSearchInput.on("change", (_e, cx) => {
      this.memberQuery = this.memberSearchInput.value();
      cx.notify();
    });
    this.memberSearchInput.on("focus", (_e, cx) => {
      this.typingInput = true;
      cx.notify();
    });
    this.memberSearchInput.on("blur", (_e, cx) => {
      this.typingInput = false;
      cx.notify();
    });

    this.replaySlider = SliderState.new({ min: 0, max: 1000, step: 1, value: 1000 });
    this.replaySlider.on("change", (val, cx) => {
      const num = Math.round(Array.isArray(val) ? val[1] : Number(val));
      if (!Number.isFinite(num)) return;
      if (this.syncingSlider || num === this.lastSyncedSliderVal) return;
      this.lastSyncedSliderVal = num;
      const total = this.graphMessages().length;
      if (!total) return;
      const idx = Math.max(0, Math.min(total, Math.round((num / 1000) * total)));
      this.stopReplay();
      this.replayIdx = idx;
      cx.notify();
    });

    // Loaded data & project context
    this.swarms = [];
    this.latestEntry = null;
    this.selectedDir = this.explicitDir;
    this.manualPin = Boolean(this.explicitDir);
    this.lastContextKey = "";
    this.activeProjectCwd = "";
    this.activeProjectName = "";
    this.matchedBy = this.explicitDir ? "pinned" : "latest";
    this.pendingSwitchDir = null;
    this.meta = null;
    this.members = {};
    this.channels = {};
    this.plan = null;
    this.view = null;
    this.messages = [];
    this.monitorState = null;
    this.rawFiles = { members: "", board: "", plan: "", view: "" };
    this.loading = false;
    this.liveOk = true;
    this.lastVisible = true;
    this.watch = null;
    this.watchedDir = null;
    this.rootWatch = null;

    if (checking()) return;

    this.reloadAll(cx);
    this.startRootWatch(cx);
    cx.timer.every(3000, (cx) => {
      if (herdrWindow()?.visible === false) {
        this.lastVisible = false;
        return;
      }
      this.reloadAll(cx);
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") this.handle.focus();
        else if (cmd === "refresh") this.reloadAll(cx);
        else if (cmd === "board" || cmd === "members" || cmd === "graph" || cmd === "overview" || cmd === "raw") {
          if (cmd === "raw") this.showRawTab = true;
          this.activeTab = cmd;
          this.tabChosen = true;
          if (cmd === "board" && this.followMode) {
            cx.timer.after(40, () => this.scrollFeedToLatest());
          }
        } else if (cmd === "filters") {
          this.activeTab = "board";
          this.tabChosen = true;
          this.filtersOpen = !this.filtersOpen;
        } else if (cmd === "replay-step") {
          const all = this.graphMessages();
          this.activeTab = "graph";
          this.tabChosen = true;
          this.seekReplay(Math.min(all.length, Math.max(1, Math.ceil(all.length * 0.6))), cx);
          continue;
        } else if (cmd === "replay-play") {
          this.activeTab = "graph";
          this.tabChosen = true;
          this.toggleReplay(cx);
          continue;
        } else if (cmd === "replay-live") {
          this.goLive(cx);
          continue;
        } else if (cmd === "picker") {
          this.swarmPickerOpen = !this.swarmPickerOpen;
        }
        cx.notify();
      }
    });
  }

  async close(_cx) {
    this.stopReplay();
    this.targetTimer?.cancel();
    this.watch?.cancel();
    this.watch = null;
    this.rootWatch?.cancel();
    this.rootWatch = null;
    this.boardSearchInput?.release?.();
    this.memberSearchInput?.release?.();
    this.replaySlider?.release?.();
    this.feedScroll?.release?.();
  }

  startRootWatch(cx) {
    cx.spawn(async (cx) => {
      for (;;) {
        try {
          this.rootWatch = watchFolder(this.swarmRoot);
          const changed = await this.rootWatch;
          if (!changed || !changed.length) return;
          this.reloadAll(cx);
        } catch {
          await cx.sleep(5000);
        }
      }
    });
  }

  ensureSwarmWatch(dir, cx) {
    if (!dir || this.watchedDir === dir) return;
    this.watch?.cancel();
    this.watch = null;
    this.watchedDir = dir;
    cx.spawn(async (cx) => {
      while (this.watchedDir === dir) {
        try {
          this.watch = watchFolder(dir);
          const changed = await this.watch;
          if (!changed || !changed.length) return;
          this.reloadSwarmData(dir, cx);
        } catch {
          await cx.sleep(3000);
        }
      }
    });
  }

  resetPerSwarmState() {
    this.stopReplay();
    this.replayIdx = null;
    this.syncSliderTo(1, 1);
    this.fromFilter = "";
    this.toFilter = "";
    this.channelFilter = "";
    this.hiddenAgents.clear();
    this.expandedSeqs.clear();
    this.targetSeq = null;
    this.overviewWho = null;
    this.threadCollapsedOverrides.clear();
    this.feedLimit = FEED_PAGE_SIZE;
    this.tabChosen = false;
    this.lastFeedHead = 0;
  }

  readHerdrContext() {
    if (checking()) {
      return {
        key: "",
        spaceId: "",
        spaceName: "",
        tabId: "",
        termAddr: "",
        cwd: "",
        projectName: "",
        tabTermAddrs: new Set(),
      };
    }
    const foc = focused();
    const allSpaces = spaces() || [];
    const allPanes = panes() || [];
    const activeSpace = allSpaces.find((s) => s.id === foc?.space) || allSpaces.find((s) => s.active) || null;
    const tabId = foc?.tab || activeSpace?.tabs?.find((t) => t.active)?.id || "";
    const focPane = allPanes.find((p) => p.pane === foc?.pane) || allPanes.find((p) => p.focused) || null;
    const tabPanes = tabId ? allPanes.filter((p) => p.tab === tabId) : [];
    const tabTermAddrs = new Set();
    for (const pn of tabPanes) {
      if (pn.terminal) tabTermAddrs.add(pn.terminal);
    }
    const termAddr = foc?.shown || foc?.terminal || focPane?.terminal || "";
    const cwd = normPath(
      foc?.cwd ||
        focPane?.cwd ||
        tabPanes.find((pn) => pn.cwd)?.cwd ||
        activeSpace?.folder ||
        ""
    );
    const projectName = repoBasename(cwd) || activeSpace?.name || "";
    const key = `${activeSpace?.id || ""}|${tabId}|${termAddr}|${cwd}`;
    return {
      key,
      spaceId: activeSpace?.id || "",
      spaceName: activeSpace?.name || "",
      tabId,
      termAddr,
      cwd,
      projectName,
      tabTermAddrs,
    };
  }

  resolveAutoSwarm(ctx, swarms, latest, liveTerms) {
    const list = Array.isArray(swarms) ? swarms : [];
    const byDir = new Map();
    const byId = new Map();
    for (const sw of list) {
      if (sw.swarm_dir) byDir.set(sw.swarm_dir, sw);
      if (sw.swarm_id) byId.set(sw.swarm_id, sw);
    }
    const terms = Array.isArray(liveTerms) ? liveTerms : [];
    const termByAddr = new Map();
    for (const t of terms) {
      if (t.address) termByAddr.set(t.address, t);
      if (t.name) termByAddr.set(t.name, t);
    }

    const findSwarmFromLabels = (t) => {
      const lbl = t?.labels || {};
      const d = lbl["swarm.dir"];
      const id = lbl["swarm.id"];
      if (d && byDir.has(d)) return byDir.get(d);
      if (id && byId.has(id)) return byId.get(id);
      return null;
    };

    const pickBest = (candidates) => {
      if (!candidates.length) return null;
      const active = candidates.find((s) => s.status !== "done");
      return active || candidates[0];
    };

    // 1) Direct focused terminal match (worker label, coordinator_terminal, or parent of a live worker)
    if (ctx.termAddr) {
      const focusedTerm = termByAddr.get(ctx.termAddr);
      const direct = findSwarmFromLabels(focusedTerm);
      if (direct) return { dir: direct.swarm_dir, matchedBy: "terminal" };

      const coordMatches = list.filter((sw) => sw.coordinator_terminal && sw.coordinator_terminal === ctx.termAddr);
      if (coordMatches.length) {
        return { dir: pickBest(coordMatches).swarm_dir, matchedBy: "terminal" };
      }

      const childMatches = [];
      for (const t of terms) {
        if (t.parent === ctx.termAddr || (focusedTerm?.name && t.parent === focusedTerm.name)) {
          const sw = findSwarmFromLabels(t);
          if (sw && !childMatches.includes(sw)) childMatches.push(sw);
        }
      }
      if (childMatches.length) {
        return { dir: pickBest(childMatches).swarm_dir, matchedBy: "terminal" };
      }
    }

    // 2) Active tab or space live swarm terminals
    const tabSpaceMatches = [];
    for (const t of terms) {
      const lbl = t?.labels || {};
      const inTab =
        (t.address && ctx.tabTermAddrs.has(t.address)) ||
        (ctx.tabId && lbl["herdr.tab"] === ctx.tabId);
      const inSpace = ctx.spaceId && lbl["herdr.space"] === ctx.spaceId;
      if (inTab || inSpace) {
        const sw = findSwarmFromLabels(t);
        if (sw && !tabSpaceMatches.includes(sw)) tabSpaceMatches.push(sw);
      }
    }
    if (tabSpaceMatches.length) {
      return { dir: pickBest(tabSpaceMatches).swarm_dir, matchedBy: "terminal" };
    }

    // 3) Match current Herdr Space / terminal cwd against swarm repo_root
    if (ctx.cwd) {
      const projMatches = list.filter((sw) => cwdMatchesSwarm(ctx.cwd, sw));
      if (projMatches.length) {
        return { dir: pickBest(projMatches).swarm_dir, matchedBy: "project" };
      }
    }

    // 4) Fallback: active swarm across any project, else latest
    const activeAny = list.find((sw) => sw.status !== "done");
    if (activeAny) return { dir: activeAny.swarm_dir, matchedBy: "latest" };
    return { dir: latest?.swarm_dir || list[0]?.swarm_dir || null, matchedBy: "latest" };
  }

  switchSwarm(dir, cx, { pin = false } = {}) {
    if (!dir) return;
    this.manualPin = pin;
    if (pin) this.matchedBy = "pinned";
    this.pendingSwitchDir = null;
    if (this.selectedDir !== dir) {
      this.selectedDir = dir;
      this.resetPerSwarmState();
      this.ensureSwarmWatch(dir, cx);
      this.reloadSwarmData(dir, cx);
    }
    cx.notify();
  }

  reloadAll(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const [idxRaw, latestRaw] = await Promise.all([
          readTextFile(`${this.swarmRoot}/index.json`),
          readTextFile(`${this.swarmRoot}/latest.json`),
        ]);
        const idx = parseJsonSafe(idxRaw, { swarms: [] });
        const latest = parseJsonSafe(latestRaw, null);
        this.swarms = Array.isArray(idx?.swarms) ? idx.swarms : [];
        this.latestEntry = latest;

        const ctx = this.readHerdrContext();
        this.lastContextKey = ctx.key;
        this.activeProjectCwd = ctx.cwd;
        this.activeProjectName = ctx.projectName;

        if (this.manualPin) {
          this.matchedBy = "pinned";
          if (!this.selectedDir) {
            this.selectedDir = this.explicitDir || latest?.swarm_dir || this.swarms[0]?.swarm_dir || null;
          }
        } else {
          const target = this.resolveAutoSwarm(ctx, this.swarms, latest, terminals());
          this.matchedBy = target.matchedBy;
          if (target.dir && target.dir !== this.selectedDir) {
            if (this.selectedDir) this.resetPerSwarmState();
            this.selectedDir = target.dir;
          }
        }
        if (this.selectedDir) {
          this.ensureSwarmWatch(this.selectedDir, cx);
          await this.loadSwarmFiles(this.selectedDir);
        }
        this.liveOk = true;
      } catch {
        this.liveOk = false;
      } finally {
        this.loading = false;
        this.syncDefaultTab();
        this.maybeAutoScrollFeed(cx);
        cx.notify();
      }
    });
  }

  reloadSwarmData(dir, cx) {
    cx.spawn(async (cx) => {
      try {
        await this.loadSwarmFiles(dir);
        this.liveOk = true;
      } catch {
        this.liveOk = false;
      } finally {
        this.syncDefaultTab();
        this.maybeAutoScrollFeed(cx);
        cx.notify();
      }
    });
  }

  async loadSwarmFiles(dir) {
    const [metaRaw, membersRaw, channelsRaw, planRaw, viewRaw, boardRaw, monRaw] = await Promise.all([
      readTextFile(`${dir}/meta.json`),
      readTextFile(`${dir}/members.json`),
      readTextFile(`${dir}/channels.json`),
      readTextFile(`${dir}/plan.json`),
      readTextFile(`${dir}/view.json`),
      readTextFile(`${dir}/board.jsonl`),
      readTextFile(`${dir}/monitor_state.json`),
    ]);
    this.meta = parseJsonSafe(metaRaw, null);
    this.members = parseJsonSafe(membersRaw, {}) ?? {};
    this.channels = parseJsonSafe(channelsRaw, {}) ?? {};
    this.plan = parseJsonSafe(planRaw, null);
    this.view = parseJsonSafe(viewRaw, null);
    this.messages = parseJsonlSafe(boardRaw);
    this.monitorState = parseJsonSafe(monRaw, null);
    this.rawFiles = {
      members: membersRaw || "",
      board: boardRaw || "",
      plan: planRaw || "",
      view: viewRaw || "",
    };
  }

  hasOverview() {
    return Boolean(this.plan || this.view);
  }

  syncDefaultTab() {
    if (!this.hasOverview() && this.activeTab === "overview") {
      this.activeTab = "board";
    }
    if (!this.showRawTab && this.activeTab === "raw") {
      this.activeTab = "board";
    }
    if (!this.tabChosen && this.meta) {
      this.activeTab = this.hasOverview() ? "overview" : "board";
    }
  }

  scrollFeedToLatest() {
    if (this.feedTotalItems > 0) {
      try {
        this.feedScroll.scroll_to_item(this.feedTotalItems - 1);
      } catch {
        // Ignore before first layout
      }
    }
  }

  maybeAutoScrollFeed(cx) {
    const visible = this.visibleBoardMessages();
    const head = visible.length ? visible[visible.length - 1].seq : 0;
    if (this.followMode && this.activeTab === "board" && head > this.lastFeedHead && visible.length > 0) {
      if (cx) cx.timer.after(30, () => this.scrollFeedToLatest());
      else this.scrollFeedToLatest();
    }
    this.lastFeedHead = head;
  }

  // ---------- Actions ----------

  openMember(name, termMap, cx) {
    const m = this.members[name];
    const term =
      (m?.terminal_addr && termMap.get(m.terminal_addr)) ||
      (m?.terminal_name && termMap.get(m.terminal_name)) ||
      null;
    if (term && term.state === "live" && term.address) {
      const hasPane = panes().some((p) => p.terminal === term.address);
      if (hasPane) run("pane.focus", { terminal: term.address });
      else run("terminal.peek", { terminal: term.address });
      return;
    }
    // Fallback when member runs in current host without a separate hc terminal: filter Board to them
    if (m) {
      this.fromFilter = name;
      this.activeTab = "board";
      this.tabChosen = true;
      cx.notify();
    }
  }

  jumpToPost(seq, cx) {
    if (!seq) return;
    this.activeTab = "board";
    this.tabChosen = true;
    this.followMode = false;
    let visible = this.visibleBoardMessages();
    let idx = visible.findIndex((m) => m.seq === seq);
    if (idx < 0 && this.hasActiveFilters()) {
      this.clearBoardFilters();
      visible = this.visibleBoardMessages();
      idx = visible.findIndex((m) => m.seq === seq);
    }
    if (idx >= 0) {
      const needed = visible.length - idx;
      if (needed > this.feedLimit) this.feedLimit = needed + 20;
      const startIdx = Math.max(0, visible.length - this.feedLimit);
      const localIdx = idx - startIdx;
      this.targetSeq = seq;
      this.targetTimer?.cancel();
      this.targetTimer = cx.timer.after(1800, (cx) => {
        if (this.targetSeq === seq) {
          this.targetSeq = null;
          cx.notify();
        }
      });
      cx.notify();
      cx.timer.after(30, () => {
        const itemIdx = this.feedSeqToIndex.get(seq) ?? localIdx;
        try {
          this.feedScroll.scroll_to_item(itemIdx);
        } catch {
          // Layout not ready
        }
      });
    } else {
      cx.notify();
    }
  }

  hasActiveFilters() {
    return Boolean(
      this.boardQuery.trim() ||
        this.fromFilter ||
        this.toFilter ||
        this.channelFilter ||
        this.hiddenAgents.size > 0
    );
  }

  hasDrawerFilters() {
    return Boolean(this.fromFilter || this.toFilter || this.hiddenAgents.size > 0);
  }

  clearBoardFilters() {
    this.boardQuery = "";
    this.boardSearchInput.set_value("");
    this.fromFilter = "";
    this.toFilter = "";
    this.channelFilter = "";
    this.hiddenAgents.clear();
  }

  visibleBoardMessages() {
    const q = this.boardQuery.trim().toLowerCase();
    const from = this.fromFilter;
    const to = this.toFilter;
    const ch = this.channelFilter;
    return this.messages.filter((m) => {
      const mCh = m.channel || "main";
      if (ch && mCh !== ch) return false;
      if (isControl(m)) {
        if (from || to || q) return false;
        return true;
      }
      if (this.hiddenAgents.has(m.from)) return false;
      if (from && m.from !== from) return false;
      const mentions = m.mentions || {};
      const mMembers = mentions.members || [];
      const mChans = mentions.channels || [];
      if (to === "@none" && (mMembers.length > 0 || mentions.all || mChans.length > 0)) return false;
      if (to === "@all" && !mentions.all) return false;
      if (to && !to.startsWith("@")) {
        const directHit = mMembers.includes(to);
        const chanHit = mChans.some((c) => {
          const mem = this.members[to];
          return mem && ((mem.channels || []).includes(c) || (mem.channels || []).includes("*"));
        });
        if (!mentions.all && !directHit && !chanHit) return false;
      }
      if (q && !`${m.from}\n${m.text || ""}\n#${m.seq}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  // ---------- Replay controls (Graph tab) ----------

  graphMessages() {
    return this.messages.filter((m) => !isControl(m) && !isRoleWorker(m.from, this.members));
  }

  syncSliderTo(upto, total) {
    const v = total > 0 ? Math.round((upto / total) * 1000) : 1000;
    const clamped = Math.max(0, Math.min(1000, v));
    this.lastSyncedSliderVal = clamped;
    this.syncingSlider = true;
    try {
      this.replaySlider.set_value(clamped);
    } finally {
      this.syncingSlider = false;
    }
  }

  stopReplay() {
    this.replayRunId += 1;
    this.replayPlaying = false;
    this.replayTimer?.cancel?.();
    this.replayTimer = null;
    this.replayTask?.cancel?.();
    this.replayTask = null;
  }

  replayDelayMs(all, idx) {
    const speed = this.replaySpeed || 1;
    if (this.replayPacing === "even" || idx <= 0 || idx >= all.length) {
      return Math.round(1400 / speed);
    }
    const prevMs = parseIsoMs(all[idx - 1]?.ts);
    const curMs = parseIsoMs(all[idx]?.ts);
    const gap = Number.isFinite(curMs - prevMs) ? Math.max(0, curMs - prevMs) : 0;
    return Math.round(Math.min(4000, Math.max(250, gap / 60 / speed)));
  }

  seekReplay(idx, cx) {
    this.stopReplay();
    const all = this.graphMessages();
    const clamped = Math.max(0, Math.min(all.length, idx));
    this.replayIdx = clamped;
    this.syncSliderTo(clamped, all.length);
    cx.notify();
  }

  goLive(cx) {
    this.stopReplay();
    this.replayIdx = null;
    const total = this.graphMessages().length;
    this.syncSliderTo(total, total);
    cx.notify();
  }

  toggleReplay(cx) {
    if (this.replayPlaying) {
      this.stopReplay();
      cx.notify();
      return;
    }
    const all = this.graphMessages();
    if (!all.length) return;
    if (this.replayIdx === null || this.replayIdx >= all.length) {
      this.replayIdx = 0;
      this.syncSliderTo(0, all.length);
    }
    this.replayRunId += 1;
    const runId = this.replayRunId;
    this.replayPlaying = true;
    this.replayTask?.cancel?.();
    this.replayTask = cx.spawn(async (cx) => {
      let delay = 300;
      while (this.replayPlaying && this.replayRunId === runId) {
        await cx.sleep(delay);
        if (!this.replayPlaying || this.replayRunId !== runId) return;
        const msgs = this.graphMessages();
        if (!msgs.length || this.replayIdx === null || this.replayIdx >= msgs.length) {
          this.stopReplay();
          cx.notify();
          return;
        }
        this.replayIdx += 1;
        this.syncSliderTo(this.replayIdx, msgs.length);
        if (this.replayIdx >= msgs.length) {
          this.stopReplay();
          cx.notify();
          return;
        }
        cx.notify();
        delay = this.replayDelayMs(msgs, this.replayIdx);
      }
    });
    cx.notify();
  }

  // ---------- Reusable UI pieces ----------

  palette(t) {
    const fg = t.foreground || "#e8eaed";
    const bg = t.background || "#0d0e11";
    return {
      bg,
      fg,
      fg2: withAlpha(fg, "cc"),
      muted: t.muted || withAlpha(fg, "8c"),
      faint: t.dim || withAlpha(fg, "59"),
      line: withAlpha(fg, "16"),
      border: t.border || withAlpha(fg, "1c"),
      fill: withAlpha(fg, "12"),
      field: withAlpha(fg, "10"),
      hover: t.hover || withAlpha(fg, "10"),
      press: withAlpha(fg, "1c"),
      card: t.surface || t.raised || bg,
      popover: t.popover || t.surface || bg,
      accent: t.accent || "#58a6ff",
      success: t.done || "#7aae66",
      warning: t.blocked || "#cab43e",
      error: t.ansi1 || "#e5534b",
      mono: settings()?.font_family || "JetBrains Mono",
    };
  }

  beeTile(p, name, { size = "sm", state = "waiting", showDot = false, killed = false } = {}) {
    const isCoord = name === "coordinator";
    const col = isCoord ? "#f3be3e" : memberAccent(name);
    const w = size === "md" ? 50 : 32;
    const h = size === "md" ? 44 : 28;
    const bw = size === "md" ? 36 : 22;
    const bh = size === "md" ? 30 : 18;
    const radius = size === "md" ? 10 : 8;
    const tileBg = isCoord ? "#25232e" : withAlpha(col, killed ? "16" : "2e");
    const wingsIcon = state === "working" && !killed ? "bee-wings-fly" : "bee-wings";
    const bodyColor = killed ? p.faint : col;
    const darkColor = isCoord ? "#14131a" : "#181920";
    const dotColor =
      state === "working"
        ? p.success
        : state === "blocked"
          ? p.warning
          : state === "error"
            ? p.error
            : null;

    return div()
      .relative()
      .flex_none()
      .w(w)
      .h(h)
      .rounded(radius)
      .bg(tileBg)
      .border(1)
      .border_color(isCoord ? withAlpha("#ffffff", "18") : withAlpha(col, "38"))
      .flex()
      .items_center()
      .justify_center()
      .when(killed, (el) => el.opacity(0.6))
      .child(
        div()
          .relative()
          .w(bw)
          .h(bh)
          .child(svg(`${ICON_BASE}/bee-body.svg`).absolute().inset_0().w(bw).h(bh).text_color(bodyColor))
          .child(svg(`${ICON_BASE}/bee-dark.svg`).absolute().inset_0().w(bw).h(bh).text_color(darkColor))
          .child(
            svg(`${ICON_BASE}/${isCoord ? "bee-crown" : "bee-antennae"}.svg`)
              .absolute()
              .inset_0()
              .w(bw)
              .h(bh)
              .text_color(isCoord ? "#ffe48a" : darkColor)
          )
          .child(svg(`${ICON_BASE}/${wingsIcon}.svg`).absolute().inset_0().w(bw).h(bh).text_color("#ffffffcc"))
      )
      .when(showDot && Boolean(dotColor), (el) =>
        el.child(
          div()
            .absolute()
            .right(-2)
            .bottom(-2)
            .size(10)
            .rounded(5)
            .bg(dotColor)
            .border(2)
            .border_color(p.bg)
        )
      );
  }

  toggleSwitch(p, id, checked, label, onToggle) {
    return h_flex()
      .id(id)
      .items_center()
      .gap(6)
      .cursor_pointer()
      .on_click((_e, cx) => onToggle(cx))
      .child(
        div()
          .relative()
          .flex_none()
          .w(24)
          .h(14)
          .rounded(7)
          .bg(checked ? p.fg2 : withAlpha(p.fg, "2e"))
          .child(
            div()
              .absolute()
              .top(2)
              .left(checked ? 12 : 2)
              .size(10)
              .rounded(5)
              .bg(p.bg)
              .transition("left", 140)
          )
      )
      .child(div().text_size(12).text_color(checked ? p.fg : p.muted).whitespace_nowrap().child(label));
  }

  dropdownMenu(p, id, open, label, isSet, options, selectedVal, onOpenChange, onPick, { compact = false } = {}) {
    const h = compact ? 26 : 28;
    const fs = compact ? 12 : 12.5;
    return Popover.new(id)
      .open(open)
      .anchor("top_left")
      .on_open_change((next, cx) => onOpenChange(next, cx))
      .trigger(
        h_flex()
          .id(`${id}-trig`)
          .h(h)
          .px(8)
          .gap(5)
          .rounded(6)
          .items_center()
          .bg(isSet ? p.fill : "#00000000")
          .cursor_pointer()
          .hover((s) => s.bg(p.hover).text_color(p.fg))
          .child(
            div()
              .max_w(150)
              .truncate()
              .text_size(fs)
              .text_color(isSet ? p.fg : p.muted)
              .child(label)
          )
          .child(iconSvg("chev-down", 12, p.faint))
      )
      .content(
        v_flex()
          .min_w(156)
          .max_h(260)
          .overflow_y_scrollbar()
          .p(4)
          .rounded(8)
          .bg(p.popover)
          .border(1)
          .border_color(p.border)
          .gap(2)
          .children(
            options.map((opt) => {
              const active = opt.value === selectedVal;
              return h_flex()
                .id(`${id}-opt-${opt.value || "all"}`)
                .h(26)
                .px(8)
                .rounded(5)
                .items_center()
                .justify_between()
                .gap(8)
                .bg(active ? p.fill : "#00000000")
                .cursor_pointer()
                .hover((s) => s.bg(p.hover))
                .on_click((_e, cx) => {
                  onPick(opt.value, cx);
                  onOpenChange(false, cx);
                })
                .child(div().text_size(12).text_color(active ? p.fg : p.fg2).truncate().child(opt.label))
                .when(active, (el) => el.child(div().size(5).rounded(3).bg(p.accent)));
            })
          )
      );
  }

  // ---------- Header & Tabs (exact AGY App look) ----------

  renderHeader(p, { postCount, teamCount, blockedCount }) {
    const overlayId = props()?.overlay;
    const title = this.meta?.title || "Untitled swarm";
    const hasOverview = this.hasOverview();
    const tabs = [
      ...(hasOverview ? [{ id: "overview", label: "Overview", badge: blockedCount > 0 ? String(blockedCount) : "" }] : []),
      { id: "board", label: "Board", count: postCount > 0 ? String(postCount) : "" },
      { id: "members", label: "Members", count: teamCount > 0 ? String(teamCount) : "" },
      { id: "graph", label: "Graph" },
      ...(this.showRawTab ? [{ id: "raw", label: "Raw" }] : []),
    ];

    const curRepo = normPath(this.meta?.repo_root);
    const curRepoName = repoBasename(curRepo);
    const distinctRepos = new Set(this.swarms.map((s) => normPath(s.repo_root)).filter(Boolean));
    const fromDifferentProject = Boolean(curRepo && this.activeProjectCwd && !cwdMatchesSwarm(this.activeProjectCwd, this.meta));
    const showProjectPill = Boolean(curRepoName && (distinctRepos.size > 1 || fromDifferentProject || this.manualPin));

    const matchHint = this.manualPin
      ? "Pinned manually"
      : this.matchedBy === "terminal"
        ? "Auto-following focused swarm terminal"
        : this.matchedBy === "project"
          ? `Auto-following project ${this.activeProjectName || curRepoName}`
          : this.activeProjectName
            ? `Auto-follow on (no swarm in ${this.activeProjectName}; showing latest)`
            : "Auto-following latest swarm";
    const titleTooltip = curRepo ? `${curRepo} · ${matchHint}` : matchHint;

    const pickerList = this.swarms.slice(0, 24);
    const curProjSwarms = this.activeProjectCwd
      ? pickerList.filter((sw) => cwdMatchesSwarm(this.activeProjectCwd, sw))
      : [];
    const otherSwarms = this.activeProjectCwd
      ? pickerList.filter((sw) => !cwdMatchesSwarm(this.activeProjectCwd, sw))
      : pickerList;

    const renderSwarmRow = (sw) => {
      const sel = sw.swarm_dir === this.selectedDir;
      const swRepo = repoBasename(sw.repo_root);
      const age = fmtShortAge(sw.updated_at || sw.created_at);
      return v_flex()
        .id(`swpick-${sw.swarm_id}`)
        .px(8)
        .py(6)
        .rounded(6)
        .gap(2)
        .bg(sel ? p.fill : "#00000000")
        .cursor_pointer()
        .tooltip(sw.repo_root ? `${sw.title || sw.swarm_id} · ${sw.repo_root}` : sw.title || sw.swarm_id)
        .hover((s) => s.bg(p.hover))
        .on_click((_e, cx) => {
          this.swarmPickerOpen = false;
          this.switchSwarm(sw.swarm_dir, cx, { pin: true });
        })
        .child(
          h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .gap(8)
            .child(
              h_flex()
                .flex_1()
                .min_w(0)
                .items_center()
                .gap(7)
                .child(
                  div()
                    .size(6)
                    .rounded(3)
                    .flex_none()
                    .bg(sw.status === "done" ? p.faint : p.success)
                )
                .child(
                  div()
                    .text_size(12.5)
                    .font_medium()
                    .text_color(sel ? p.fg : p.fg2)
                    .truncate()
                    .child(sw.title || sw.swarm_id)
                )
            )
            .child(
              div()
                .flex_none()
                .text_size(10.5)
                .text_color(sel ? p.accent : p.faint)
                .child(sel ? (this.manualPin ? "pinned" : "current") : age)
            )
        )
        .when(Boolean(swRepo), (el) =>
          el.child(
            h_flex()
              .pl(13)
              .items_center()
              .gap(6)
              .child(
                div()
                  .font_family(p.mono)
                  .text_size(10.5)
                  .text_color(p.muted)
                  .truncate()
                  .child(swRepo)
              )
              .child(
                div()
                  .text_size(10)
                  .text_color(p.faint)
                  .child(sw.status === "done" ? "· done" : "· active")
              )
          )
        );
    };

    const pickerSectionHeader = (label) =>
      div()
        .px(8)
        .pt(6)
        .pb(2)
        .text_size(10)
        .font_semibold()
        .text_color(p.faint)
        .child(label);

    const titleEl =
      this.swarms.length > 0
        ? Popover.new("swarm-picker")
            .open(this.swarmPickerOpen)
            .anchor("top_left")
            .on_open_change((open, cx) => {
              this.swarmPickerOpen = open;
              cx.notify();
            })
            .trigger(
              h_flex()
                .id("swarm-title-trigger")
                .items_center()
                .gap(6)
                .min_w(0)
                .cursor_pointer()
                .rounded(6)
                .px(4)
                .ml(-4)
                .tooltip(titleTooltip)
                .hover((s) => s.bg(p.hover))
                .child(div().text_size(14).font_semibold().text_color(p.fg).truncate().child(title))
                .when(showProjectPill, (el) =>
                  el.child(
                    h_flex()
                      .flex_none()
                      .h(18)
                      .px(6)
                      .rounded(4)
                      .bg(p.fill)
                      .border(1)
                      .border_color(fromDifferentProject ? p.border : p.line)
                      .items_center()
                      .gap(4)
                      .child(
                        div()
                          .font_family(p.mono)
                          .text_size(10.5)
                          .text_color(fromDifferentProject ? p.fg2 : p.muted)
                          .child(curRepoName)
                      )
                      .when(this.manualPin, (inner) =>
                        inner.child(div().text_size(9.5).text_color(p.faint).child("· pin"))
                      )
                  )
                )
                .child(iconSvg("chev-down", 13, p.muted))
            )
            .content(
              v_flex()
                .w(320)
                .max_h(360)
                .overflow_y_scrollbar()
                .p(6)
                .rounded(8)
                .bg(p.popover)
                .border(1)
                .border_color(p.border)
                .gap(2)
                .child(
                  h_flex()
                    .id("swarm-autofollow-toggle")
                    .px(8)
                    .py(6)
                    .rounded(6)
                    .items_center()
                    .justify_between()
                    .gap(8)
                    .cursor_pointer()
                    .hover((s) => s.bg(p.hover))
                    .on_click((_e, cx) => {
                      if (this.manualPin) {
                        this.manualPin = false;
                        const ctx = this.readHerdrContext();
                        this.lastContextKey = ctx.key;
                        this.activeProjectCwd = ctx.cwd;
                        this.activeProjectName = ctx.projectName;
                        const target = this.resolveAutoSwarm(ctx, this.swarms, this.latestEntry, terminals());
                        this.matchedBy = target.matchedBy;
                        if (target.dir) this.switchSwarm(target.dir, cx, { pin: false });
                        else cx.notify();
                      } else {
                        this.manualPin = true;
                        this.matchedBy = "pinned";
                        cx.notify();
                      }
                    })
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(1)
                        .child(div().text_size(12).font_medium().text_color(p.fg).child("Auto-follow active space"))
                        .child(
                          div()
                            .text_size(10.5)
                            .text_color(p.muted)
                            .truncate()
                            .child(
                              this.activeProjectName
                                ? `Active space: ${this.activeProjectName}`
                                : "Follows focused terminal & project"
                            )
                        )
                    )
                    .child(
                      div()
                        .w(26)
                        .h(14)
                        .rounded(7)
                        .flex_none()
                        .bg(!this.manualPin ? p.fg : p.fill)
                        .p(2)
                        .flex()
                        .items_center()
                        .when(!this.manualPin, (el) => el.justify_end())
                        .child(div().size(10).rounded(5).bg(!this.manualPin ? p.bg : p.muted))
                    )
                )
                .child(div().w_full().h(1).my(3).bg(p.line))
                .when(curProjSwarms.length > 0, (el) =>
                  el
                    .child(pickerSectionHeader(`THIS PROJECT · ${(this.activeProjectName || repoBasename(this.activeProjectCwd)).toUpperCase()}`))
                    .children(curProjSwarms.map(renderSwarmRow))
                    .when(otherSwarms.length > 0, (inner) =>
                      inner
                        .child(pickerSectionHeader("OTHER PROJECTS"))
                        .children(otherSwarms.map(renderSwarmRow))
                    )
                )
                .when(curProjSwarms.length === 0, (el) =>
                  el
                    .child(
                      pickerSectionHeader(
                        this.activeProjectName
                          ? `ALL SWARMS · NONE IN ${this.activeProjectName.toUpperCase()}`
                          : "ALL SWARMS"
                      )
                    )
                    .children(pickerList.map(renderSwarmRow))
                )
            )
        : div().text_size(14).font_semibold().text_color(p.fg).truncate().child(title);

    return v_flex()
      .w_full()
      .flex_none()
      .bg(p.bg)
      .border_b(1)
      .border_color(p.line)
      .child(
        h_flex()
          .w_full()
          .justify_center()
          .px(16)
          .child(
            v_flex()
              .w_full()
              .max_w(760)
              .pt(14)
              .gap(4)
              .child(
                h_flex()
                  .w_full()
                  .items_center()
                  .justify_between()
                  .gap(12)
                  .child(h_flex().flex_1().min_w(0).items_center().child(titleEl))
                  .child(
                    h_flex()
                      .flex_none()
                      .items_center()
                      .gap(8)
                      .child(
                        h_flex()
                          .id("swarm-live-indicator")
                          .items_center()
                          .gap(6)
                          .h(20)
                          .tooltip(this.liveOk ? "Updates automatically from ~/.local/share/herdr-swarm" : "Reconnecting")
                          .child(
                            div()
                              .size(6)
                              .rounded(3)
                              .bg(this.liveOk ? p.success : p.warning)
                              .when(this.liveOk, (el) => el.loop("opacity", { from: 0.45, to: 1.0, period: 2000 }))
                          )
                          .child(div().text_size(12).text_color(p.muted).child(this.liveOk ? "Live" : "Reconnecting"))
                      )
                      .child(
                        div()
                          .id("swarm-raw-toggle")
                          .px(5)
                          .h(22)
                          .rounded(5)
                          .bg(this.showRawTab ? p.fill : "#00000000")
                          .flex()
                          .items_center()
                          .justify_center()
                          .font_family(p.mono)
                          .text_size(10.5)
                          .text_color(this.showRawTab ? p.fg : p.faint)
                          .cursor_pointer()
                          .tooltip("Toggle Raw JSON/JSONL tab")
                          .hover((s) => s.bg(p.hover).text_color(p.fg))
                          .on_click((_e, cx) => {
                            this.showRawTab = !this.showRawTab;
                            if (this.showRawTab) {
                              this.activeTab = "raw";
                              this.tabChosen = true;
                            } else if (this.activeTab === "raw") {
                              this.activeTab = "board";
                            }
                            cx.notify();
                          })
                          .child("{}")
                      )
                      .when(Boolean(overlayId), (el) =>
                        el.child(
                          div()
                            .id("swarm-close")
                            .size(24)
                            .rounded(5)
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover((s) => s.bg(p.hover))
                            .tooltip("Close (Esc)")
                            .on_click(() => closeOverlay(overlayId))
                            .child(iconSvg("close", 14, p.muted))
                        )
                      )
                  )
              )
              .child(
                h_flex()
                  .w_full()
                  .mt(4)
                  .gap(20)
                  .children(
                    tabs.map((tab) => {
                      const active = this.activeTab === tab.id;
                      return v_flex()
                        .id(`tab-${tab.id}`)
                        .h(34)
                        .justify_between()
                        .cursor_pointer()
                        .hover((s) => s.text_color(p.fg))
                        .on_click((_e, cx) => {
                          this.activeTab = tab.id;
                          this.tabChosen = true;
                          if (tab.id === "board" && this.followMode) {
                            cx.timer.after(30, () => this.scrollFeedToLatest());
                          }
                          cx.notify();
                        })
                        .child(
                          h_flex()
                            .flex_1()
                            .items_center()
                            .gap(6)
                            .child(
                              div()
                                .text_size(13)
                                .font_medium()
                                .text_color(active ? p.fg : p.muted)
                                .child(tab.label)
                            )
                            .when(Boolean(tab.count), (el) =>
                              el.child(div().text_size(12).text_color(p.muted).child(tab.count))
                            )
                            .when(Boolean(tab.badge), (el) =>
                              el.child(
                                div()
                                  .min_w(16)
                                  .h(16)
                                  .px(5)
                                  .rounded(8)
                                  .bg(withAlpha(p.warning, "28"))
                                  .flex()
                                  .items_center()
                                  .justify_center()
                                  .text_size(10.5)
                                  .font_semibold()
                                  .text_color(p.warning)
                                  .child(tab.badge)
                              )
                            )
                        )
                        .child(
                          div()
                            .w_full()
                            .h(2)
                            .rounded_t(2)
                            .bg(active ? p.fg : "#00000000")
                        );
                    })
                  )
              )
          )
      );
  }

  // ---------- Board Tab ----------

  renderBoardTab(p, memberRows, termMap) {
    const allMemberNames = Object.keys(this.members);
    const posterNames = [...new Set([...allMemberNames, ...this.messages.filter((m) => !isControl(m)).map((m) => m.from)])];
    const channelNames = Object.keys(this.channels);
    const hasMultiChannels = channelNames.length > 1;

    const visibleAll = this.visibleBoardMessages();
    const startIdx = Math.max(0, visibleAll.length - this.feedLimit);
    const hiddenOlder = startIdx;
    const visible = startIdx > 0 ? visibleAll.slice(startIdx) : visibleAll;

    // Count posts per member & per channel
    const postCountByMember = new Map();
    const postCountByChannel = new Map();
    for (const m of this.messages) {
      if (isControl(m)) continue;
      postCountByMember.set(m.from, (postCountByMember.get(m.from) || 0) + 1);
      const ch = m.channel || "main";
      postCountByChannel.set(ch, (postCountByChannel.get(ch) || 0) + 1);
    }

    // Unread divider based on coordinator's (or viewer's) last_read_seq
    const viewer = this.members[this.asMember];
    const readCursor = viewer ? Number(viewer.last_read_seq || 0) : null;
    let firstUnreadSeq = 0;
    if (readCursor !== null && readCursor > 0) {
      for (const m of visible) {
        if (!isControl(m) && m.seq > readCursor && m.from !== this.asMember) {
          firstUnreadSeq = m.seq;
          break;
        }
      }
    }

    const fromOptions = [
      { value: "", label: "From anyone" },
      ...posterNames.map((n) => ({ value: n, label: `From ${n}` })),
    ];
    const toOptions = [
      { value: "", label: "To anyone" },
      { value: "@none", label: "To no one" },
      { value: "@all", label: "To @all" },
      ...allMemberNames.map((n) => ({ value: n, label: `To ${n}` })),
    ];
    const channelOptions = [
      { value: "", label: "All channels" },
      ...channelNames.map((c) => ({
        value: c,
        label: `#${c}${this.channels[c]?.archived ? " (archived)" : ""}`,
      })),
    ];

    const drawerActive = this.hasDrawerFilters();
    const hasAnyPosts = this.messages.some((m) => !isControl(m));

    const toolbar = h_flex()
      .w_full()
      .flex_none()
      .justify_center()
      .px(16)
      .pt(12)
      .pb(8)
      .bg(p.bg)
      .child(
        v_flex()
          .w_full()
          .max_w(760)
          .gap(8)
          .child(
            h_flex()
              .w_full()
              .items_center()
              .gap(6)
              .child(
                h_flex()
                  .id("board-search-box")
                  .flex_1()
                  .min_w(0)
                  .h(32)
                  .px(10)
                  .gap(8)
                  .items_center()
                  .rounded(8)
                  .bg(p.field)
                  .border(1)
                  .border_color(this.typingInput ? withAlpha(p.accent, "88") : "#00000000")
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .child(iconSvg("search", 14, p.muted))
                  .child(
                    Input.new(this.boardSearchInput)
                      .flex_1()
                      .min_w(0)
                      .h_full()
                      .text_size(13)
                      .text_color(p.fg)
                  )
                  .when(this.boardQuery.length > 0, (el) =>
                    el.child(
                      div()
                        .id("board-search-clear")
                        .size(20)
                        .rounded(4)
                        .flex()
                        .items_center()
                        .justify_center()
                        .cursor_pointer()
                        .hover((s) => s.bg(p.hover))
                        .on_click((_e, cx) => {
                          this.boardQuery = "";
                          this.boardSearchInput.set_value("");
                          cx.notify();
                        })
                        .child(iconSvg("close", 12, p.muted))
                    )
                  )
              )
              .child(
                div()
                  .id("board-filter-toggle")
                  .relative()
                  .size(32)
                  .flex_none()
                  .rounded(6)
                  .bg(this.filtersOpen ? p.fill : "#00000000")
                  .flex()
                  .items_center()
                  .justify_center()
                  .cursor_pointer()
                  .tooltip(drawerActive ? "Filters (active)" : "Filters")
                  .hover((s) => s.bg(p.hover))
                  .on_click((_e, cx) => {
                    this.filtersOpen = !this.filtersOpen;
                    cx.notify();
                  })
                  .child(iconSvg("filter", 16, this.filtersOpen ? p.fg : p.muted))
                  .when(drawerActive, (el) =>
                    el.child(
                      div()
                        .absolute()
                        .top(6)
                        .right(6)
                        .size(6)
                        .rounded(3)
                        .bg(p.accent)
                    )
                  )
              )
          )
          .when(hasMultiChannels, (el) =>
            el.child(
              h_flex()
                .w_full()
                .gap(4)
                .flex_wrap()
                .child(
                  div()
                    .id("chtab-all")
                    .h(26)
                    .px(10)
                    .rounded(6)
                    .bg(!this.channelFilter ? p.fill : "#00000000")
                    .flex()
                    .items_center()
                    .text_size(12)
                    .font_medium()
                    .text_color(!this.channelFilter ? p.fg : p.muted)
                    .cursor_pointer()
                    .hover((s) => s.bg(p.hover).text_color(p.fg))
                    .on_click((_e, cx) => {
                      this.channelFilter = "";
                      cx.notify();
                    })
                    .child("All")
                )
                .children(
                  channelNames.map((cname) => {
                    const sel = this.channelFilter === cname;
                    const ch = this.channels[cname];
                    const cnt = postCountByChannel.get(cname) || 0;
                    return h_flex()
                      .id(`chtab-${cname}`)
                      .h(26)
                      .px(10)
                      .gap(5)
                      .rounded(6)
                      .items_center()
                      .bg(sel ? p.fill : "#00000000")
                      .cursor_pointer()
                      .tooltip(ch?.topic ? `#${cname} · ${ch.topic}` : `#${cname}`)
                      .hover((s) => s.bg(p.hover))
                      .on_click((_e, cx) => {
                        this.channelFilter = cname;
                        cx.notify();
                      })
                      .child(
                        div()
                          .text_size(12)
                          .text_color(ch?.archived ? p.faint : sel ? p.fg : p.muted)
                          .when(sel, (d) => d.font_medium())
                          .child(`#${cname}`)
                      )
                      .when(cnt > 0, (d) =>
                        d.child(div().text_size(11).text_color(p.faint).child(String(cnt)))
                      );
                  })
                )
            )
          )
          .when(this.filtersOpen, (el) =>
            el.child(
              v_flex()
                .w_full()
                .gap(8)
                .pt(2)
                .child(
                  h_flex()
                    .w_full()
                    .items_center()
                    .flex_wrap()
                    .gap(6)
                    .child(
                      this.dropdownMenu(
                        p,
                        "flt-from",
                        this.fromPopoverOpen,
                        this.fromFilter ? `From ${this.fromFilter}` : "From anyone",
                        Boolean(this.fromFilter),
                        fromOptions,
                        this.fromFilter,
                        (open, cx) => {
                          this.fromPopoverOpen = open;
                          cx.notify();
                        },
                        (val, cx) => {
                          this.fromFilter = val;
                          cx.notify();
                        }
                      )
                    )
                    .child(
                      this.dropdownMenu(
                        p,
                        "flt-to",
                        this.toPopoverOpen,
                        this.toFilter === "@none"
                          ? "To no one"
                          : this.toFilter === "@all"
                            ? "To @all"
                            : this.toFilter
                              ? `To ${this.toFilter}`
                              : "To anyone",
                        Boolean(this.toFilter),
                        toOptions,
                        this.toFilter,
                        (open, cx) => {
                          this.toPopoverOpen = open;
                          cx.notify();
                        },
                        (val, cx) => {
                          this.toFilter = val;
                          cx.notify();
                        }
                      )
                    )
                    .when(hasMultiChannels, (row) =>
                      row.child(
                        this.dropdownMenu(
                          p,
                          "flt-ch",
                          this.chPopoverOpen,
                          this.channelFilter ? `#${this.channelFilter}` : "All channels",
                          Boolean(this.channelFilter),
                          channelOptions,
                          this.channelFilter,
                          (open, cx) => {
                            this.chPopoverOpen = open;
                            cx.notify();
                          },
                          (val, cx) => {
                            this.channelFilter = val;
                            cx.notify();
                          }
                        )
                      )
                    )
                    .child(div().flex_1())
                    .child(
                      this.toggleSwitch(p, "flt-follow", this.followMode, "Follow", (cx) => {
                        this.followMode = !this.followMode;
                        if (this.followMode && visible.length) {
                          try {
                            this.feedScroll.scroll_to_item(visible.length - 1);
                          } catch {}
                        }
                        cx.notify();
                      })
                    )
                )
                .child(
                  h_flex()
                    .w_full()
                    .flex_wrap()
                    .gap(5)
                    .children(
                      memberRows.map((r) => {
                        const hidden = this.hiddenAgents.has(r.name);
                        const cnt = postCountByMember.get(r.name) || 0;
                        const killed = r.live.state === "killed";
                        return h_flex()
                          .id(`chip-${r.name}`)
                          .h(26)
                          .px(10)
                          .gap(6)
                          .rounded(13)
                          .items_center()
                          .bg(hidden ? "#00000000" : p.fill)
                          .when(hidden, (c) => c.border(1).border_color(p.line))
                          .cursor_pointer()
                          .hover((s) => s.bg(p.press))
                          .tooltip(hidden ? `Hidden; click to show @${r.name}` : `Click to hide @${r.name}`)
                          .on_click((_e, cx) => {
                            if (this.hiddenAgents.has(r.name)) this.hiddenAgents.delete(r.name);
                            else this.hiddenAgents.add(r.name);
                            cx.notify();
                          })
                          .child(
                            div()
                              .text_size(12)
                              .text_color(hidden || killed ? p.faint : p.fg)
                              .child(r.name)
                          )
                          .child(div().text_size(11).text_color(hidden ? p.faint : p.muted).child(String(cnt)));
                      })
                    )
                    .when(this.hasActiveFilters(), (row) =>
                      row.child(
                        div()
                          .id("flt-clear-inline")
                          .h(26)
                          .px(8)
                          .rounded(6)
                          .flex()
                          .items_center()
                          .text_size(11.5)
                          .text_color(p.muted)
                          .cursor_pointer()
                          .hover((s) => s.bg(p.hover).text_color(p.fg))
                          .on_click((_e, cx) => {
                            this.clearBoardFilters();
                            cx.notify();
                          })
                          .child("Clear all")
                      )
                    )
                )
            )
          )
      );

    const feedItems = [];
    this.feedSeqToIndex = new Map();
    const centerRow = (child) => h_flex().w_full().justify_center().px(16).child(div().w_full().max_w(760).child(child));
    if (hiddenOlder > 0) {
      feedItems.push(
        centerRow(
          h_flex()
            .w_full()
            .justify_center()
            .pb(10)
            .child(
              div()
                .id("load-earlier")
                .h(28)
                .px(12)
                .rounded(6)
                .bg(p.fill)
                .flex()
                .items_center()
                .text_size(12)
                .text_color(p.fg)
                .cursor_pointer()
                .hover((s) => s.bg(p.press))
                .on_click((_e, cx) => {
                  this.followMode = false;
                  this.feedLimit += FEED_PAGE_SIZE;
                  cx.notify();
                })
                .child(`Show ${plural(Math.min(FEED_PAGE_SIZE, hiddenOlder), "earlier post")} (${hiddenOlder} older)`)
            )
        )
      );
    }

    for (const m of visible) {
      if (firstUnreadSeq && m.seq === firstUnreadSeq) {
        feedItems.push(
          centerRow(
            h_flex()
              .id("unread-divider")
              .w_full()
              .my(10)
              .gap(8)
              .items_center()
              .child(div().text_size(11).font_medium().text_color(p.accent).child("New"))
              .child(div().flex_1().h(1).bg(withAlpha(p.accent, "4d")))
          )
        );
      }

      if (isControl(m)) {
        const cleanCtrl = String(m.text || "").replace(/^\[channel\s+/, "").replace(/\]$/, "");
        this.feedSeqToIndex.set(m.seq, feedItems.length);
        feedItems.push(
          centerRow(
            h_flex()
              .id(`msg-${m.seq}`)
              .w_full()
              .px(10)
              .py(4)
              .gap(8)
              .items_center()
              .justify_between()
              .child(div().flex_1().min_w(0).text_size(12).text_color(p.muted).child(cleanCtrl))
              .child(
                div()
                  .flex_none()
                  .font_family(p.mono)
                  .text_size(11)
                  .text_color(p.faint)
                  .child(fmtClock(parseIsoMs(m.ts)))
              )
          )
        );
        continue;
      }

      const recips = formatRecipients(m, allMemberNames);
      const bodyRaw = recips.length > 0 ? stripLeadingMentions(m.text) : String(m.text || "");
      const isExpanded = this.expandedSeqs.has(m.seq);
      const textColPx = Math.max(220, Math.min(760, this.boardWidth) - 96);
      const boardLineCols = Math.max(30, Math.floor(textColPx / 7.6));
      const clampInfo = clampPostText(bodyRaw, 2, boardLineCols);
      const shownText = isExpanded || !clampInfo.clamped ? bodyRaw : clampInfo.text;
      const isTarget = this.targetSeq === m.seq;
      const isUnread = firstUnreadSeq > 0 && m.seq >= firstUnreadSeq && m.from !== this.asMember;
      const mCh = m.channel || "main";
      const authorRow = memberRows.find((r) => r.name === m.from);
      const authorState = authorRow?.live?.state || "waiting";

      this.feedSeqToIndex.set(m.seq, feedItems.length);
      feedItems.push(
        centerRow(
          h_flex()
            .id(`msg-${m.seq}`)
            .w_full()
            .px(10)
            .py(10)
            .gap(12)
            .rounded(8)
            .items_start()
            .bg(
              isTarget
                ? withAlpha(p.accent, "26")
                : isUnread
                  ? withAlpha(p.accent, "10")
                  : "#00000000"
            )
            .when(clampInfo.clamped, (el) =>
              el.cursor_pointer().on_click((_e, cx) => {
                if (this.expandedSeqs.has(m.seq)) this.expandedSeqs.delete(m.seq);
                else {
                  this.expandedSeqs.add(m.seq);
                  this.followMode = false;
                }
                cx.notify();
              })
            )
            .hover((s) => s.bg(isTarget ? withAlpha(p.accent, "2c") : p.hover))
            .child(
              div()
                .id(`msg-av-${m.seq}`)
                .mt(1)
                .cursor_pointer()
                .tooltip(`Open @${m.from}`)
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.openMember(m.from, termMap, cx);
                })
                .child(
                  this.beeTile(p, m.from, {
                    size: "sm",
                    state: authorState,
                    killed: authorState === "killed",
                  })
                )
            )
            .child(
              v_flex()
                .flex_1()
                .min_w(0)
                .gap(3)
                .child(
                  h_flex()
                    .w_full()
                    .items_center()
                    .justify_between()
                    .gap(8)
                    .child(
                      h_flex()
                        .flex_1()
                        .min_w(0)
                        .items_center()
                        .flex_wrap()
                        .gap(6)
                        .child(
                          div()
                            .id(`msg-auth-${m.seq}`)
                            .text_size(13)
                            .font_semibold()
                            .text_color(p.fg)
                            .cursor_pointer()
                            .hover((s) => s.underline())
                            .on_click((_e, cx) => {
                              cx.stop_propagation();
                              this.openMember(m.from, termMap, cx);
                            })
                            .child(`@${m.from}`)
                        )
                        .when(mCh !== "main", (el) =>
                          el.child(
                            div()
                              .id(`msg-ch-${m.seq}`)
                              .h(18)
                              .px(6)
                              .rounded(9)
                              .bg(withAlpha(p.accent, "20"))
                              .flex()
                              .items_center()
                              .font_family(p.mono)
                              .text_size(10.5)
                              .text_color(p.fg2)
                              .cursor_pointer()
                              .hover((s) => s.bg(withAlpha(p.accent, "34")).text_color(p.fg))
                              .on_click((_e, cx) => {
                                cx.stop_propagation();
                                this.channelFilter = mCh;
                                cx.notify();
                              })
                              .child(`#${mCh}`)
                          )
                        )
                        .when(recips.length > 0, (el) =>
                          el.child(
                            h_flex()
                              .items_center()
                              .flex_wrap()
                              .gap(4)
                              .child(iconSvg("arrow-right", 11, p.faint))
                              .children(
                                recips.map((tok) =>
                                  div().text_size(12).text_color(p.muted).child(tok)
                                )
                              )
                          )
                        )
                    )
                    .child(
                      div()
                        .flex_none()
                        .font_family(p.mono)
                        .text_size(11)
                        .text_color(p.faint)
                        .whitespace_nowrap()
                        .child(`#${m.seq} · ${fmtClock(parseIsoMs(m.ts))}`)
                    )
                )
                .child(
                  div()
                    .w_full()
                    .text_size(13)
                    .line_height(1.55)
                    .text_color(p.fg2)
                    .child(
                      TextView.markdown(`md-msg-${m.seq}-${isExpanded ? "open" : "clamp"}`, linkifyMarkdown(shownText))
                        .raw_html(false)
                        .selectable(true)
                        .on_link_click((url, cx) => {
                          if (url.startsWith("swarm-seq://")) {
                            const target = Number(url.slice("swarm-seq://".length));
                            if (Number.isInteger(target) && target > 0) this.jumpToPost(target, cx);
                          } else if (url.startsWith("http://") || url.startsWith("https://")) {
                            cx.open_url(url);
                          }
                        })
                    )
                )
                .when(clampInfo.clamped, (el) =>
                  el.child(
                    div()
                      .id(`msg-more-${m.seq}`)
                      .pt(2)
                      .text_size(11.5)
                      .text_color(p.muted)
                      .cursor_pointer()
                      .hover((s) => s.text_color(p.fg))
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        if (this.expandedSeqs.has(m.seq)) this.expandedSeqs.delete(m.seq);
                        else {
                          this.expandedSeqs.add(m.seq);
                          this.followMode = false;
                        }
                        cx.notify();
                      })
                      .child(isExpanded ? "Show less" : "Show more")
                  )
                )
            )
        )
      );
    }
    this.feedTotalItems = feedItems.length;

    const emptyFeed = v_flex()
      .w_full()
      .py(48)
      .px(16)
      .items_center()
      .gap(6)
      .child(iconSvg(hasAnyPosts ? "search" : "inbox", 18, p.faint))
      .child(
        div()
          .text_size(13)
          .font_medium()
          .text_color(p.fg)
          .child(hasAnyPosts ? "No posts match" : "No posts yet")
      )
      .child(
        div()
          .text_size(12.5)
          .text_color(p.muted)
          .child(
            hasAnyPosts
              ? "Try a different search or member filter."
              : "Posts to the swarm board will appear here as members talk."
          )
      )
      .when(hasAnyPosts && this.hasActiveFilters(), (el) =>
        el.child(
          div()
            .id("empty-clear-filters")
            .mt(6)
            .h(28)
            .px(12)
            .rounded(6)
            .bg(p.fill)
            .flex()
            .items_center()
            .text_size(12)
            .text_color(p.fg)
            .cursor_pointer()
            .hover((s) => s.bg(p.press))
            .on_click((_e, cx) => {
              this.clearBoardFilters();
              cx.notify();
            })
            .child("Clear filters")
        )
      );

    return v_flex()
      .relative()
      .flex_1()
      .min_h(0)
      .w_full()
      .child(toolbar)
      .child(
        div()
          .relative()
          .flex_1()
          .min_h(0)
          .w_full()
          .child(
            v_flex()
              .id("board-feed-scroll")
              .track_scroll(this.feedScroll)
              .size_full()
              .overflow_y_scroll()
              .gap(2)
              .pb(28)
              .on_size_change((sz, cx) => {
                const zoom = Number(settings()?.zoom) || 1;
                const logical = Math.max(360, Math.round(sz.width / zoom));
                if (Math.abs(logical - this.boardWidth) >= 12) {
                  this.boardWidth = logical;
                  cx.notify();
                }
              })
              .when(feedItems.length === 0, (el) => el.child(centerRow(emptyFeed)))
              .when(feedItems.length > 0, (el) => el.children(feedItems))
          )
          .child(Scrollbar.vertical("board-feed-scroll").absolute().inset_0())
      )
      .when(!this.followMode && visible.length > 6, (el) =>
        el.child(
          h_flex()
            .id("jump-latest-btn")
            .absolute()
            .right(18)
            .bottom(16)
            .h(28)
            .pl(8)
            .pr(12)
            .gap(4)
            .rounded(14)
            .bg(p.card)
            .border(1)
            .border_color(p.border)
            .items_center()
            .cursor_pointer()
            .hover((s) => s.bg(p.hover))
            .on_click((_e, cx) => {
              this.followMode = true;
              try {
                this.feedScroll.scroll_to_item(Math.max(0, this.feedTotalItems - 1));
              } catch {}
              cx.notify();
            })
            .child(iconSvg("arrow-down", 13, p.fg))
            .child(div().text_size(12).font_medium().text_color(p.fg).child("Latest"))
        )
      );
  }

  // ---------- Members Tab (exact AGY App grouping: Coordinator / Active / Standing by / Retired) ----------

  renderMembersTab(p, memberRows, termMap) {
    const q = this.memberQuery.trim().toLowerCase();
    const isFinished = this.meta?.status === "done";

    // Build last post per member
    const lastPostByMember = new Map();
    const postCountByMember = new Map();
    for (const m of this.messages) {
      if (isControl(m)) continue;
      lastPostByMember.set(m.from, m);
      postCountByMember.set(m.from, (postCountByMember.get(m.from) || 0) + 1);
    }

    const matchesQuery = (r) => {
      if (!q) return true;
      const last = lastPostByMember.get(r.name);
      const hay = [
        r.name,
        r.role,
        r.member.branch || "",
        r.member.cwd || "",
        (r.member.channels || []).join(" "),
        r.live.state,
        r.live.activity || "",
        this.plan?.tasks?.[r.name] || "",
        last?.text || "",
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    };

    const coordRow = memberRows.find((r) => r.name === "coordinator") || null;
    const observers = memberRows.filter((r) => r.name !== "coordinator" && isRoleWorker(r.member, this.members));
    const taskWorkers = memberRows.filter((r) => r.name !== "coordinator" && !isRoleWorker(r.member, this.members));

    const liveWorkers = taskWorkers.filter((r) => r.live.state !== "killed");
    const retiredWorkers = taskWorkers.filter((r) => r.live.state === "killed");

    const isAct = (r) =>
      !isFinished && (r.live.state === "blocked" || r.live.state === "error" || r.live.state === "working");
    const urgency = { blocked: 0, error: 1, working: 2, waiting: 3, stopped: 4, killed: 5 };

    const activeWorkers = liveWorkers
      .filter(isAct)
      .sort((a, b) => (urgency[a.live.state] ?? 9) - (urgency[b.live.state] ?? 9) || a.name.localeCompare(b.name))
      .filter(matchesQuery);
    const standbyWorkers = liveWorkers
      .filter((r) => !isAct(r))
      .sort((a, b) => (b.member.last_post_seq || 0) - (a.member.last_post_seq || 0) || a.name.localeCompare(b.name))
      .filter(matchesQuery);
    const filteredRetired = retiredWorkers.filter(matchesQuery);
    const filteredObservers = observers.filter(matchesQuery);
    const anyObserverBlocked = filteredObservers.some((r) => r.live.state === "blocked" || r.live.state === "error");

    const renderMemberRow = (r) => {
      const isCoord = r.name === "coordinator";
      const st = r.live.state;
      const killed = st === "killed";
      const hasLiveTerm = Boolean(r.live.term && r.live.term.state === "live");
      const last = lastPostByMember.get(r.name);
      const count = postCountByMember.get(r.name) || 0;
      const taskTitle = this.plan?.tasks?.[r.name] || "";

      // Meta string: model · #lastSeq (matching AGY App)
      const metaParts = [];
      const modelStr = r.member.model || r.live.term?.program?.key || "claude";
      if (modelStr) metaParts.push(modelStr);
      if (last?.seq) metaParts.push(`#${last.seq}`);
      else if (count > 0) metaParts.push(plural(count, "post"));
      const metaStr = metaParts.join(" · ");

      // Inline status tag
      let statLabel = "";
      let statColor = p.muted;
      if (isCoord) {
        if (st === "blocked") {
          statLabel = "Needs you";
          statColor = p.warning;
        } else if (st === "working") {
          statLabel = "Coordinator · Working";
          statColor = p.accent;
        } else {
          statLabel = "Coordinator";
        }
      } else if (killed) {
        statLabel = taskTitle || "Retired";
      } else if (st === "blocked") {
        statLabel = r.live.blockedKind ? `Needs you (${r.live.blockedKind})` : "Needs you";
        statColor = p.warning;
      } else if (st === "error") {
        statLabel = "Error";
        statColor = p.error;
      } else if (st === "stopped") {
        statLabel = "Stopped";
        statColor = p.error;
      } else if (st === "working") {
        statLabel = "Working";
        statColor = p.accent;
      } else if (taskTitle) {
        statLabel = taskTitle;
      } else if (r.role && r.role !== "worker") {
        statLabel = r.role;
      }

      // Tags (workspace/worktree + non-main channels, only when swarm uses multiple channels)
      const tags = [];
      if (r.member.workspace_mode === "worktree" || r.member.branch) {
        tags.push(shortWorkspace(r.member.cwd, r.member.branch));
      }
      const hasMultiChannels = Object.keys(this.channels).length > 1;
      const chs = (r.member.channels || []).filter((c) => c && c !== "main");
      if (hasMultiChannels && chs.length > 0) {
        tags.push(chs.includes("*") ? "all channels" : chs.map((c) => `#${c}`).join(" "));
      }

      // Body / activity line
      let bodyText = "";
      let isLiveActivity = false;
      if (!isFinished && !killed && st === "blocked") {
        bodyText = r.live.activity || "Waiting for Claude Code confirmation — click to Peek";
      } else if (!isFinished && !killed && st === "working" && r.live.activity) {
        bodyText = r.live.activity;
        isLiveActivity = true;
      } else if (last?.text) {
        bodyText = cleanSnippet(last.text, 160);
      } else if (taskTitle && statLabel !== taskTitle) {
        bodyText = taskTitle;
      }

      return h_flex()
        .id(`mem-${r.name}`)
        .w_full()
        .px(10)
        .py(10)
        .gap(12)
        .rounded(10)
        .items_start()
        .when(killed, (el) => el.opacity(0.68))
        .cursor_pointer()
        .hover((s) => s.bg(p.hover))
        .on_click((_e, cx) => this.openMember(r.name, termMap, cx))
        .child(
          this.beeTile(p, r.name, {
            size: "md",
            state: isFinished || killed ? "waiting" : st,
            showDot: !isFinished && !killed,
            killed,
          })
        )
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(2)
            .child(
              h_flex()
                .w_full()
                .items_center()
                .justify_between()
                .gap(8)
                .min_h(22)
                .child(
                  h_flex()
                    .flex_1()
                    .min_w(0)
                    .items_center()
                    .gap(8)
                    .child(div().text_size(13).font_semibold().text_color(p.fg).whitespace_nowrap().child(`@${r.name}`))
                    .when(Boolean(statLabel), (el) =>
                      el.child(
                        div()
                          .truncate()
                          .text_size(12)
                          .when(statColor !== p.muted, (d) => d.font_medium())
                          .text_color(statColor)
                          .child(statLabel)
                      )
                    )
                )
                .child(
                  h_flex()
                    .flex_none()
                    .items_center()
                    .gap(6)
                    .when(Boolean(metaStr), (el) =>
                      el.child(
                        div()
                          .font_family(p.mono)
                          .text_size(11)
                          .text_color(p.faint)
                          .whitespace_nowrap()
                          .child(metaStr)
                      )
                    )
                    .when(hasLiveTerm, (el) =>
                      el.child(
                        div()
                          .id(`mem-tab-${r.name}`)
                          .h(20)
                          .px(6)
                          .rounded(4)
                          .bg(p.fill)
                          .flex()
                          .items_center()
                          .text_size(10.5)
                          .text_color(p.muted)
                          .cursor_pointer()
                          .tooltip("Keep terminal as a Herdr tab")
                          .hover((s) => s.bg(p.press).text_color(p.fg))
                          .on_click((_e, cx) => {
                            cx.stop_propagation();
                            run("terminal.keep", { terminal: r.live.term.address });
                          })
                          .child("Tab")
                      )
                    )
                )
            )
            .when(!isCoord && !killed && (st === "working" || st === "blocked") && Boolean(taskTitle), (el) =>
              el.child(div().text_size(12).text_color(p.muted).truncate().child(taskTitle))
            )
            .when(tags.length > 0, (el) =>
              el.child(
                h_flex()
                  .flex_wrap()
                  .gap(4)
                  .pt(2)
                  .children(
                    tags.map((tg) =>
                      div()
                        .h(18)
                        .px(6)
                        .rounded(9)
                        .bg(p.fill)
                        .flex()
                        .items_center()
                        .text_size(11)
                        .text_color(p.muted)
                        .child(tg)
                    )
                  )
              )
            )
            .when(Boolean(bodyText), (el) =>
              el.child(
                div()
                  .pt(2)
                  .text_size(12.5)
                  .line_height(1.45)
                  .text_color(isLiveActivity ? p.fg : st === "blocked" ? p.warning : p.muted)
                  .truncate()
                  .child(bodyText)
              )
            )
        );
    };

    const renderGroup = (label, list) =>
      v_flex()
        .w_full()
        .gap(2)
        .child(
          h_flex()
            .items_center()
            .gap(6)
            .pb(4)
            .child(div().text_size(11).font_semibold().text_color(p.muted).child(label.toUpperCase()))
            .child(div().text_size(11).font_medium().text_color(p.faint).child(String(list.length)))
        )
        .children(list.map(renderMemberRow));

    const coordShown = coordRow && matchesQuery(coordRow);
    const anyMatches =
      coordShown ||
      activeWorkers.length > 0 ||
      standbyWorkers.length > 0 ||
      filteredRetired.length > 0 ||
      filteredObservers.length > 0;

    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .child(
        h_flex()
          .w_full()
          .flex_none()
          .justify_center()
          .px(16)
          .pt(12)
          .pb(8)
          .child(
            h_flex()
              .id("member-search-box")
              .w_full()
              .max_w(760)
              .h(32)
              .px(10)
              .gap(8)
              .items_center()
              .rounded(8)
              .bg(p.field)
              .border(1)
              .border_color(this.typingInput ? withAlpha(p.accent, "88") : "#00000000")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(iconSvg("search", 14, p.muted))
              .child(
                Input.new(this.memberSearchInput)
                  .flex_1()
                  .min_w(0)
                  .h_full()
                  .text_size(13)
                  .text_color(p.fg)
              )
              .when(this.memberQuery.length > 0, (el) =>
                el.child(
                  div()
                    .id("member-search-clear")
                    .size(20)
                    .rounded(4)
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover((s) => s.bg(p.hover))
                    .on_click((_e, cx) => {
                      this.memberQuery = "";
                      this.memberSearchInput.set_value("");
                      cx.notify();
                    })
                    .child(iconSvg("close", 12, p.muted))
                )
              )
          )
      )
      .child(
        v_flex()
          .id("members-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .pb(28)
          .child(
            h_flex()
              .w_full()
              .justify_center()
              .px(16)
              .child(
                v_flex()
                  .w_full()
                  .max_w(760)
                  .gap(14)
                  .when(coordShown, (el) =>
                    el.child(
                      v_flex()
                        .w_full()
                        .pb(10)
                        .border_b(1)
                        .border_color(p.line)
                        .child(renderMemberRow(coordRow))
                    )
                  )
                  .when(activeWorkers.length > 0, (el) => el.child(renderGroup("Active", activeWorkers)))
                  .when(standbyWorkers.length > 0, (el) =>
                    el.child(renderGroup(isFinished ? "Team" : "Standing by", standbyWorkers))
                  )
                  .when(filteredObservers.length > 0, (el) => {
                    const obsOpen = this.showObservers || anyObserverBlocked || Boolean(q);
                    return el.child(
                      v_flex()
                        .w_full()
                        .pt(8)
                        .border_t(1)
                        .border_color(p.line)
                        .gap(4)
                        .child(
                          h_flex()
                            .id("toggle-observers")
                            .h(28)
                            .items_center()
                            .justify_between()
                            .rounded(6)
                            .cursor_pointer()
                            .hover((s) => s.text_color(p.fg))
                            .on_click((_e, cx) => {
                              this.showObservers = !this.showObservers;
                              cx.notify();
                            })
                            .child(
                              h_flex()
                                .items_center()
                                .gap(6)
                                .child(div().text_size(11).font_semibold().text_color(p.muted).child("OBSERVERS"))
                                .child(div().text_size(11).text_color(p.faint).child(String(filteredObservers.length)))
                            )
                            .child(iconSvg(obsOpen ? "chev-down" : "chev-right", 13, p.faint))
                        )
                        .when(obsOpen, (inner) => inner.children(filteredObservers.map(renderMemberRow)))
                    );
                  })
                  .when(filteredRetired.length > 0, (el) => {
                    const retOpen = this.showRetired || Boolean(q);
                    return el.child(
                      v_flex()
                        .w_full()
                        .pt(8)
                        .border_t(1)
                        .border_color(p.line)
                        .gap(4)
                        .child(
                          h_flex()
                            .id("toggle-retired")
                            .h(28)
                            .items_center()
                            .justify_between()
                            .rounded(6)
                            .cursor_pointer()
                            .hover((s) => s.text_color(p.fg))
                            .on_click((_e, cx) => {
                              this.showRetired = !this.showRetired;
                              cx.notify();
                            })
                            .child(
                              h_flex()
                                .items_center()
                                .gap(6)
                                .child(div().text_size(11).font_semibold().text_color(p.muted).child("RETIRED"))
                                .child(div().text_size(11).text_color(p.faint).child(String(filteredRetired.length)))
                            )
                            .child(iconSvg(retOpen ? "chev-down" : "chev-right", 13, p.faint))
                        )
                        .when(retOpen, (inner) => inner.children(filteredRetired.map(renderMemberRow)))
                    );
                  })
                  .when(!anyMatches, (el) =>
                    el.child(
                      v_flex()
                        .w_full()
                        .py(40)
                        .items_center()
                        .gap(6)
                        .child(iconSvg("search", 18, p.faint))
                        .child(div().text_size(13).font_medium().text_color(p.fg).child("No members match"))
                    )
                  )
              )
          )
      );
  }

  // ---------- Graph Tab (exact AGY App Mention Graph + Replay Bar) ----------

  buildGraphModel(all, width) {
    const replaying = this.replayIdx !== null;
    const upto = replaying ? Math.max(0, Math.min(this.replayIdx, all.length)) : all.length;

    const memberList = Object.values(this.members);
    const memberNames = new Set(memberList.map((m) => m.name));
    const outsiders = [...new Set(all.map((m) => m.from))].filter(
      (n) => !memberNames.has(n) && !isRoleWorker(n, this.members)
    );

    const allNodes = [
      ...memberList
        .filter((m) => !isRoleWorker(m, this.members))
        .sort((a, b) => (a.role === "coordinator" ? -1 : b.role === "coordinator" ? 1 : a.name.localeCompare(b.name)))
        .map((m) => ({ id: m.name, row: m.role === "coordinator" ? 0 : 1, m })),
      ...outsiders.map((n) => ({ id: n, row: 2, m: null })),
    ];

    const active = new Set(["coordinator"]);
    const edges = new Map();
    const unaddressed = new Map();
    const broadcasts = new Map();
    const bump = (k, field) => {
      const e = edges.get(k) || { direct: 0, viaAll: 0 };
      e[field]++;
      edges.set(k, e);
    };

    for (let i = 0; i < upto; i++) {
      const m = all[i];
      if (isRoleWorker(m.from, this.members)) continue;
      active.add(m.from);
      const { direct, viaAll } = targetsOf(m, this.expandAll, this.members);
      if (m.mentions?.all) {
        broadcasts.set(m.from, (broadcasts.get(m.from) || 0) + 1);
      }
      const hadRawMention = (m.mentions?.members || []).some((n) => n !== m.from);
      if (!direct.size && !viaAll.size && !m.mentions?.all && !hadRawMention) {
        unaddressed.set(m.from, (unaddressed.get(m.from) || 0) + 1);
      }
      for (const t of direct) {
        active.add(t);
        bump(`${m.from}>${t}`, "direct");
      }
      for (const t of viaAll) {
        if (!this.hideInactive) active.add(t);
        bump(`${m.from}>${t}`, "viaAll");
      }
    }

    const current = replaying && upto > 0 ? all[upto - 1] : null;
    const currentDirect =
      current && !isRoleWorker(current.from, this.members)
        ? new Set([current.from, ...targetsOf(current, false, this.members).direct])
        : new Set();

    const isKilled = (n) => Boolean(n.m?.state === "killed");
    const nodes = this.hideInactive
      ? allNodes.filter((n) => currentDirect.has(n.id) || (active.has(n.id) && !isKilled(n)))
      : allNodes;

    const { pos, height } = layoutGraphNodes(nodes, width);
    const isActive = (id) => !replaying || active.has(id);

    let curTargets = new Set();
    if (current) {
      const { direct, viaAll } = targetsOf(current, this.expandAll, this.members);
      curTargets = new Set([...direct, ...viaAll]);
    }
    const isCur = (from, to) => Boolean(current && from === current.from && curTargets.has(to));

    let max = 1;
    for (const [k, e] of edges) {
      const [from, to] = k.split(">");
      if (pos.has(from) && pos.has(to)) {
        const total = e.direct + e.viaAll;
        if (total > max) max = total;
      }
    }

    return {
      nodes,
      pos,
      height,
      edges,
      unaddressed,
      broadcasts,
      current,
      curTargets,
      max,
      isActive,
      isCur,
      replaying,
      upto,
    };
  }

  renderGraphTab(p, memberRows, termMap) {
    const all = this.graphMessages();
    const total = all.length;
    const replaying = this.replayIdx !== null;
    const shownUpto = replaying ? Math.min(this.replayIdx, total) : total;
    const g = this.buildGraphModel(all, Math.max(360, Math.min(760, this.graphWidth)));
    const memberByName = new Map(memberRows.map((r) => [r.name, r]));
    const allMemberNames = Object.keys(this.members);

    // Time span / replay label
    const firstMs = all.length ? parseIsoMs(all[0].ts) : NaN;
    const lastMs = all.length ? parseIsoMs(all[all.length - 1].ts) : NaN;
    const curMs = g.current ? parseIsoMs(g.current.ts) : NaN;

    const pacingLabel = PACING_OPTIONS.find((x) => x.id === this.replayPacing)?.label || "Even pacing";
    const canBack = shownUpto > 0;
    const canFwd = replaying && shownUpto < total;
    const canStart = this.replayIdx !== 0 && total > 0;

    // Build native GPUI vector paths for Graph edges, arrowheads, dashed rings, and replay dots
    const pathElements = [];
    const countLabels = [];
    const dotMarkers = [];
    const gpuiWin = globalThis.window;

    // 1. Dashed outer rings ("posted with no mention")
    for (const n of g.nodes) {
      const ringCount = g.unaddressed.get(n.id) || 0;
      if (!ringCount) continue;
      const pos = g.pos.get(n.id);
      if (!pos) continue;
      const pb = roundedRectPath(
        PathBuilder.stroke(1).dash_array([2.5, 2.5]),
        pos.x - pos.w / 2 - 4,
        pos.y - pos.h / 2 - 4,
        pos.w + 8,
        pos.h + 8,
        pos.h / 2 + 4
      );
      const col = withAlpha(p.fg, g.isActive(n.id) ? "4d" : "18");
      pathElements.push(gpuiWin.paint_path(pb.build(), col).absolute().inset_0());
    }

    // 2. Curved Bezier edges + arrowheads
    for (const [k, e] of g.edges) {
      const [from, to] = k.split(">");
      const a = g.pos.get(from);
      const b = g.pos.get(to);
      if (!a || !b) continue;
      const n = e.direct + e.viaAll;
      const geom = edgeGeom(a, b);
      const strokeW = 1 + (3 * n) / g.max;
      const cur = g.isCur(from, to);

      const pb = PathBuilder.stroke(strokeW);
      if (!e.direct) pb.dash_array([4, 4]);
      pb.move_to(geom.start.x, geom.start.y).curve_to(geom.end.x, geom.end.y, geom.mx, geom.my);

      const edgeAlpha = cur ? "d9" : g.replaying ? "22" : e.direct ? "4a" : "30";
      pathElements.push(gpuiWin.paint_path(pb.build(), withAlpha(p.fg, edgeAlpha)).absolute().inset_0());

      const ahPts = arrowHeadPoints(geom.end, { x: geom.mx, y: geom.my });
      const ahPath = PathBuilder.fill().add_polygon(ahPts, true).build();
      const ahAlpha = cur ? "d9" : g.replaying ? "33" : "78";
      pathElements.push(gpuiWin.paint_path(ahPath, withAlpha(p.fg, ahAlpha)).absolute().inset_0());

      if (n > 1) {
        countLabels.push({ x: geom.labelX, y: geom.labelY, text: String(n), cur });
      }
      if (cur) {
        dotMarkers.push({ x: geom.end.x, y: geom.end.y });
      }
    }

    // 3. Node pills
    const nodeElements = g.nodes.map((n) => {
      const pos = g.pos.get(n.id);
      const row = memberByName.get(n.id);
      const st = row?.live?.state || (n.m?.state === "killed" ? "killed" : "waiting");
      const killed = st === "killed";
      const hot = Boolean(g.current && (n.id === g.current.from || g.curTargets.has(n.id)));
      const bcast = this.expandAll ? 0 : g.broadcasts.get(n.id) || 0;
      const inactive = !g.isActive(n.id);

      const dotEl =
        st === "working"
          ? div().size(7).rounded(4).flex_none().bg(p.success)
          : st === "blocked"
            ? div().size(7).rounded(4).flex_none().bg(p.warning)
            : st === "error" || st === "stopped"
              ? div().size(7).rounded(4).flex_none().bg(p.error)
              : killed
                ? div().size(7).rounded(4).flex_none().bg(p.faint)
                : div().size(7).rounded(4).flex_none().border(1.5).border_color(p.faint);

      return div()
        .id(`gnode-${n.id}`)
        .absolute()
        .left(Math.round(pos.x - pos.w / 2))
        .top(Math.round(pos.y - pos.h / 2))
        .w(Math.round(pos.w))
        .h(pos.h)
        .rounded(pos.h / 2)
        .bg(hot ? p.fill : p.bg)
        .border(hot ? 1.5 : 1)
        .border_color(hot ? p.fg : withAlpha(p.fg, killed ? "24" : "3a"))
        .px(11)
        .flex()
        .items_center()
        .gap(7)
        .cursor_pointer()
        .when(inactive, (el) => el.opacity(0.24))
        .hover((s) => s.border_color(withAlpha(p.fg, "88")))
        .tooltip(`@${n.id} (${st}) — Click to open terminal, Shift+click to filter Board`)
        .on_click((e, cx) => {
          if (e.modifiers?.shift) {
            this.fromFilter = n.id;
            this.activeTab = "board";
            this.tabChosen = true;
            cx.notify();
          } else {
            this.openMember(n.id, termMap, cx);
          }
        })
        .child(dotEl)
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(12)
            .font_medium()
            .text_color(killed ? p.muted : p.fg)
            .child(n.id)
        )
        .when(bcast > 0, (el) =>
          el.child(
            div()
              .absolute()
              .right(-4)
              .top(-7)
              .h(14)
              .px(5)
              .rounded(7)
              .bg(p.bg)
              .border(1)
              .border_color(withAlpha(p.fg, "30"))
              .flex()
              .items_center()
              .text_size(9)
              .font_semibold()
              .text_color(p.muted)
              .child(`@all ${bcast}`)
          )
        );
    });

    const countElements = countLabels.map((c, idx) =>
      div()
        .id(`gcnt-${idx}`)
        .absolute()
        .left(Math.round(c.x - 9))
        .top(Math.round(c.y - 8))
        .w(18)
        .h(16)
        .rounded(8)
        .bg(p.bg)
        .flex()
        .items_center()
        .justify_center()
        .text_size(10)
        .font_medium()
        .text_color(c.cur ? p.fg : p.muted)
        .child(c.text)
    );

    const dotElements = dotMarkers.map((d, idx) =>
      div()
        .id(`gdot-${idx}`)
        .absolute()
        .left(Math.round(d.x - 5))
        .top(Math.round(d.y - 5))
        .size(10)
        .rounded(5)
        .bg(p.fg)
        .border(2)
        .border_color(p.bg)
    );

    // Replay caption card when stepping through posts
    const replayCaption = g.current
      ? (() => {
          const recips = formatRecipients(g.current, allMemberNames);
          const bodyText = recips.length ? stripLeadingMentions(g.current.text) : g.current.text || "";
          return v_flex()
            .w_full()
            .mt(12)
            .p(12)
            .rounded(8)
            .bg(p.fill)
            .gap(6)
            .child(
              h_flex()
                .w_full()
                .items_center()
                .justify_between()
                .gap(8)
                .child(
                  h_flex()
                    .items_center()
                    .flex_wrap()
                    .gap(6)
                    .child(div().text_size(13).font_semibold().text_color(p.fg).child(`@${g.current.from}`))
                    .when(recips.length > 0, (el) =>
                      el.child(
                        h_flex()
                          .items_center()
                          .gap(4)
                          .child(iconSvg("arrow-right", 11, p.faint))
                          .children(recips.map((tok) => div().text_size(12).text_color(p.muted).child(tok)))
                      )
                    )
                )
                .child(
                  div()
                    .id("replay-cap-seq")
                    .font_family(p.mono)
                    .text_size(11)
                    .text_color(p.muted)
                    .cursor_pointer()
                    .hover((s) => s.text_color(p.fg).underline())
                    .tooltip("Jump to this post on the Board")
                    .on_click((_e, cx) => this.jumpToPost(g.current.seq, cx))
                    .child(`#${g.current.seq} · ${fmtClock(curMs)}`)
                )
            )
            .child(
              div()
                .w_full()
                .max_h(180)
                .overflow_y_scrollbar()
                .text_size(13)
                .line_height(1.55)
                .text_color(p.fg2)
                .child(
                  TextView.markdown(`replay-cap-md-${g.current.seq}`, linkifyMarkdown(bodyText))
                    .raw_html(false)
                    .selectable(true)
                    .on_link_click((url, cx) => {
                      if (url.startsWith("swarm-seq://")) {
                        const target = Number(url.slice("swarm-seq://".length));
                        if (target > 0) this.jumpToPost(target, cx);
                      }
                    })
                )
            );
        })()
      : null;

    return v_flex()
      .id("graph-scroll")
      .flex_1()
      .min_h(0)
      .w_full()
      .overflow_y_scrollbar()
      .pb(28)
      .child(
        h_flex()
          .w_full()
          .justify_center()
          .px(16)
          .pt(12)
          .child(
            v_flex()
              .id("graph-col")
              .w_full()
              .max_w(760)
              .on_size_change((sz, cx) => {
                const zoom = Number(settings()?.zoom) || 1;
                const logical = Math.max(360, Math.round(sz.width / zoom));
                if (Math.abs(logical - this.graphWidth) >= 8) {
                  this.graphWidth = logical;
                  cx.notify();
                }
              })
              .gap(8)
              // Player Row 1: controls + slider + Live pill
              .child(
                h_flex()
                  .w_full()
                  .items_center()
                  .gap(8)
                  .child(
                    h_flex()
                      .items_center()
                      .gap(2)
                      .child(
                        div()
                          .id("replay-start")
                          .size(28)
                          .rounded(6)
                          .flex()
                          .items_center()
                          .justify_center()
                          .when(canStart, (el) =>
                            el.cursor_pointer().hover((s) => s.bg(p.hover)).on_click((_e, cx) => this.seekReplay(0, cx))
                          )
                          .when(!canStart, (el) => el.opacity(0.35))
                          .tooltip("Jump to start")
                          .child(iconSvg("skip-start", 15, p.muted))
                      )
                      .child(
                        div()
                          .id("replay-back")
                          .size(28)
                          .rounded(6)
                          .flex()
                          .items_center()
                          .justify_center()
                          .when(canBack, (el) =>
                            el
                              .cursor_pointer()
                              .hover((s) => s.bg(p.hover))
                              .on_click((_e, cx) => this.seekReplay(shownUpto - 1, cx))
                          )
                          .when(!canBack, (el) => el.opacity(0.35))
                          .tooltip("Previous post (←)")
                          .child(iconSvg("chev-left", 15, p.muted))
                      )
                      .child(
                        div()
                          .id("replay-play")
                          .size(28)
                          .rounded(6)
                          .bg(p.fill)
                          .flex()
                          .items_center()
                          .justify_center()
                          .when(total > 0, (el) =>
                            el.cursor_pointer().hover((s) => s.bg(p.press)).on_click((_e, cx) => this.toggleReplay(cx))
                          )
                          .when(total === 0, (el) => el.opacity(0.35))
                          .tooltip(this.replayPlaying ? "Pause replay (Space)" : "Play replay (Space)")
                          .child(iconSvg(this.replayPlaying ? "pause" : "play", 14, p.fg))
                      )
                      .child(
                        div()
                          .id("replay-fwd")
                          .size(28)
                          .rounded(6)
                          .flex()
                          .items_center()
                          .justify_center()
                          .when(canFwd, (el) =>
                            el
                              .cursor_pointer()
                              .hover((s) => s.bg(p.hover))
                              .on_click((_e, cx) => this.seekReplay(shownUpto + 1, cx))
                          )
                          .when(!canFwd, (el) => el.opacity(0.35))
                          .tooltip("Next post (→)")
                          .child(iconSvg("chev-right", 15, p.muted))
                      )
                  )
                  .child(
                    div()
                      .flex_1()
                      .min_w(80)
                      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                      .child(
                        Slider.new(this.replaySlider).child(
                          SliderTrack.new(this.replaySlider)
                            .flex()
                            .items_center()
                            .h(22)
                            .w_full()
                            .cursor_pointer()
                            .child(
                              SliderIndicator.new(this.replaySlider)
                                .relative()
                                .w_full()
                                .h(3)
                                .rounded(2)
                                .bg(withAlpha(p.fg, "22"))
                                .range_style((fill) => fill.rounded(2).bg(p.fg2))
                                .child(
                                  SliderThumb.new(this.replaySlider)
                                    .id("replay-thumb")
                                    .size(12)
                                    .rounded(6)
                                    .bg(p.fg)
                                    .border(2)
                                    .border_color(p.bg)
                                    .ml(-6)
                                    .mt(-4.5)
                                )
                            )
                        )
                      )
                  )
                  .child(
                    h_flex()
                      .id("replay-live")
                      .h(26)
                      .px(10)
                      .gap(6)
                      .rounded(13)
                      .items_center()
                      .cursor_pointer()
                      .hover((s) => s.bg(p.hover))
                      .tooltip("Show all posts and follow live (L)")
                      .on_click((_e, cx) => this.goLive(cx))
                      .child(
                        div()
                          .size(6)
                          .rounded(3)
                          .bg(!replaying ? p.success : p.faint)
                          .when(!replaying, (el) => el.loop("opacity", { from: 0.45, to: 1.0, period: 2000 }))
                      )
                      .child(div().text_size(12).text_color(!replaying ? p.fg : p.muted).child("Live"))
                  )
              )
              // Player Row 2: counts/duration + Hide inactive + Expand @all + Even pacing + 1x
              .child(
                h_flex()
                  .w_full()
                  .items_center()
                  .justify_between()
                  .flex_wrap()
                  .gap(8)
                  .child(
                    h_flex()
                      .items_center()
                      .gap(5)
                      .when(!replaying, (el) =>
                        el
                          .child(div().text_size(12).font_semibold().text_color(p.fg).child(plural(total, "post")))
                          .when(total > 1 && Number.isFinite(lastMs - firstMs), (inner) =>
                            inner.child(
                              div()
                                .text_size(12)
                                .text_color(p.muted)
                                .child(`over ${fmtDur(lastMs - firstMs)}`)
                            )
                          )
                      )
                      .when(replaying, (el) =>
                        el
                          .child(div().text_size(12).font_semibold().text_color(p.fg).child(String(shownUpto)))
                          .child(
                            div()
                              .text_size(12)
                              .text_color(p.muted)
                              .child(
                                `of ${total}` +
                                  (g.current
                                    ? ` · #${g.current.seq} at ${fmtClock(curMs)} (+${fmtDur(curMs - firstMs)})`
                                    : "")
                              )
                          )
                      )
                  )
                  .child(
                    h_flex()
                      .items_center()
                      .flex_wrap()
                      .gap(12)
                      .child(
                        this.toggleSwitch(p, "g-hide-inactive", this.hideInactive, "Hide inactive", (cx) => {
                          this.hideInactive = !this.hideInactive;
                          cx.notify();
                        })
                      )
                      .child(
                        this.toggleSwitch(p, "g-expand-all", this.expandAll, "Expand @all", (cx) => {
                          this.expandAll = !this.expandAll;
                          cx.notify();
                        })
                      )
                      .child(
                        this.dropdownMenu(
                          p,
                          "g-pacing",
                          this.pacingPopoverOpen,
                          pacingLabel,
                          false,
                          PACING_OPTIONS.map((o) => ({ value: o.id, label: o.label })),
                          this.replayPacing,
                          (open, cx) => {
                            this.pacingPopoverOpen = open;
                            cx.notify();
                          },
                          (val, cx) => {
                            this.replayPacing = val;
                            cx.notify();
                          },
                          { compact: true }
                        )
                      )
                      .child(
                        this.dropdownMenu(
                          p,
                          "g-speed",
                          this.speedPopoverOpen,
                          `${this.replaySpeed}×`,
                          false,
                          SPEED_OPTIONS.map((sp) => ({ value: String(sp), label: `${sp}×` })),
                          String(this.replaySpeed),
                          (open, cx) => {
                            this.speedPopoverOpen = open;
                            cx.notify();
                          },
                          (val, cx) => {
                            this.replaySpeed = Number(val) || 1;
                            cx.notify();
                          },
                          { compact: true }
                        )
                      )
                  )
              )
              // Vector Mention Graph Surface
              .child(
                div()
                  .id("graph-stage")
                  .relative()
                  .w(Math.max(360, Math.min(760, this.graphWidth)))
                  .h(g.height)
                  .mt(4)
                  .children(pathElements)
                  .children(nodeElements)
                  .children(countElements)
                  .children(dotElements)
              )
              // Graph Legend (matching AGY App verbatim)
              .child(
                v_flex()
                  .w_full()
                  .mt(4)
                  .gap(6)
                  .child(
                    h_flex()
                      .flex_wrap()
                      .items_center()
                      .gap(16)
                      .child(
                        h_flex()
                          .items_center()
                          .gap(6)
                          .child(svg(`${ICON_BASE}/legend-solid.svg`).w(22).h(8).flex_none().text_color(p.muted))
                          .child(div().text_size(11).text_color(p.muted).child("@mention, width = count"))
                      )
                      .child(
                        h_flex()
                          .items_center()
                          .gap(6)
                          .child(svg(`${ICON_BASE}/legend-dash.svg`).w(22).h(8).flex_none().text_color(p.muted))
                          .child(div().text_size(11).text_color(p.muted).child("via @all"))
                      )
                      .child(
                        h_flex()
                          .items_center()
                          .gap(6)
                          .child(svg(`${ICON_BASE}/legend-ring.svg`).w(16).h(10).flex_none().text_color(p.muted))
                          .child(div().text_size(11).text_color(p.muted).child("posted with no mention"))
                      )
                  )
                  .child(
                    h_flex()
                      .items_center()
                      .gap(6)
                      .child(
                        div()
                          .h(16)
                          .px(6)
                          .rounded(8)
                          .bg(p.fill)
                          .flex()
                          .items_center()
                          .text_size(9.5)
                          .font_semibold()
                          .text_color(p.muted)
                          .child("@all 2")
                      )
                      .child(div().text_size(11).text_color(p.muted).child("@all posts, drawn by Expand @all"))
                  )
              )
              .when(Boolean(replayCaption), (el) => el.child(replayCaption))
          )
      );
  }

  // ---------- Overview Tab (calm AGY hive.js style when plan.json / view.json exists) ----------

  renderOverviewTab(p, memberRows, termMap) {
    const isFinished = this.meta?.status === "done";
    const goal =
      this.view?.goal ||
      this.plan?.goal ||
      (this.meta ? { title: this.meta.title, line: this.meta.repo_root || "" } : null);
    const blockedRows = memberRows.filter((r) => r.live.state === "blocked" || r.live.state === "error");
    const nonCtrl = this.messages.filter((m) => !isControl(m));
    const latestSeq = nonCtrl.length ? nonCtrl[nonCtrl.length - 1].seq : 0;
    const recentStalls = isFinished
      ? []
      : nonCtrl
          .filter((m) => {
            const sender = this.members[m.from];
            const fromMonitor = sender?.role === "monitor" || /^monitor(?:-\d+)?$/i.test(String(m.from || ""));
            return fromMonitor && typeof m.text === "string" && /\[stall\]/i.test(m.text);
          })
          .filter((m) => m.seq >= latestSeq - 2)
          .slice(-2);
    const screenshots = nonCtrl.flatMap((m) =>
      Array.isArray(m.screenshots) ? m.screenshots.map((s) => ({ ...s, seq: m.seq, from: m.from })) : []
    );

    const rawThreads = this.view?.threads || this.plan?.threads || [];
    const wsById = new Map((this.view?.workstreams || []).map((w) => [w.id, w]));
    const attList = this.view?.attention || [];
    const memberByName = new Map(memberRows.map((r) => [r.name, r]));
    const who = this.overviewWho;

    // Build task summary across workstreams (view.json) or plan tasks
    const allTasks = [];
    if (Array.isArray(this.view?.workstreams) && this.view.workstreams.length > 0) {
      for (const ws of this.view.workstreams) {
        if (who && !(ws.owners || []).includes(who)) continue;
        allTasks.push({
          id: ws.id,
          title: ws.short?.title || ws.title,
          note: ws.short?.line || ws.note || "",
          owners: ws.owners || [],
          state: ws.state === "done" ? "done" : ws.state === "blocked" || ws.state === "failed" ? "blocked" : ws.state === "queued" ? "queued" : "running",
          progress: ws.progress || null,
        });
      }
    } else if (this.plan?.tasks && typeof this.plan.tasks === "object") {
      for (const [mname, desc] of Object.entries(this.plan.tasks)) {
        if (who && mname !== who) continue;
        const row = memberByName.get(mname);
        const st = row?.live?.state;
        const mapped =
          isFinished || st === "killed"
            ? "done"
            : st === "blocked" || st === "error"
              ? "blocked"
              : st === "working"
                ? "running"
                : "queued";
        allTasks.push({ id: mname, title: String(desc || mname), note: row?.live?.activity || "", owners: [mname], state: mapped, progress: null });
      }
    }

    const runningTasks = allTasks.filter((t) => t.state === "running" || t.state === "blocked");
    const doneTasks = allTasks.filter((t) => t.state === "done");
    const queuedTasks = allTasks.filter((t) => t.state === "queued");

    const crew = memberRows.filter(
      (r) => r.name !== "coordinator" && !isRoleWorker(r.member, this.members) && r.live.state !== "killed"
    );

    const statusDotFor = (st) => {
      if (st === "done") return div().size(14).rounded(7).bg(withAlpha(p.success, "33")).flex().items_center().justify_center().text_size(9).font_bold().text_color(p.success).child("✓");
      if (st === "blocked") return div().size(12).rounded(6).border(2).border_color(p.warning);
      if (st === "running") return svg(`${ICON_BASE}/spinner.svg`).size(13).flex_none().text_color(p.accent).spin(900);
      return div().size(12).rounded(6).border(1.5).border_color(p.faint);
    };

    return v_flex()
      .id("overview-scroll")
      .flex_1()
      .min_h(0)
      .w_full()
      .overflow_y_scrollbar()
      .pb(28)
      .child(
        h_flex()
          .w_full()
          .justify_center()
          .px(16)
          .pt(12)
          .child(
            v_flex()
              .w_full()
              .max_w(760)
              .gap(12)
              // Attention / Blocked / Stall banner
              .when(blockedRows.length > 0 || recentStalls.length > 0 || attList.length > 0, (el) =>
                el.child(
                  v_flex()
                    .w_full()
                    .p(12)
                    .rounded(10)
                    .bg(withAlpha(p.warning, "16"))
                    .border(1)
                    .border_color(withAlpha(p.warning, "55"))
                    .gap(8)
                    .child(
                      h_flex()
                        .items_center()
                        .gap(7)
                        .child(div().size(8).rounded(4).bg(p.warning))
                        .child(div().text_size(13).font_semibold().text_color(p.fg).child("Needs attention"))
                    )
                    .children(
                      blockedRows.map((r) =>
                        h_flex()
                          .id(`ov-blk-${r.name}`)
                          .w_full()
                          .px(10)
                          .py(7)
                          .rounded(8)
                          .bg(p.bg)
                          .items_center()
                          .justify_between()
                          .gap(8)
                          .cursor_pointer()
                          .hover((s) => s.bg(p.hover))
                          .on_click((_e, cx) => this.openMember(r.name, termMap, cx))
                          .child(
                            div()
                              .flex_1()
                              .text_size(12.5)
                              .text_color(p.fg)
                              .child(`@${r.name} is ${r.live.state}${r.live.blockedKind ? ` (${r.live.blockedKind})` : ""}`)
                          )
                          .child(
                            div()
                              .h(22)
                              .px(8)
                              .rounded(5)
                              .bg(p.fill)
                              .flex()
                              .items_center()
                              .text_size(11.5)
                              .font_medium()
                              .text_color(p.fg)
                              .child("Peek")
                          )
                      )
                    )
                    .children(
                      attList.slice(0, 4).map((a, idx) =>
                        v_flex()
                          .id(`ov-att-${a.id || idx}`)
                          .px(10)
                          .py(7)
                          .rounded(8)
                          .bg(p.bg)
                          .gap(2)
                          .child(
                            h_flex()
                              .items_center()
                              .gap(6)
                              .child(div().text_size(10.5).font_semibold().text_color(p.warning).child(String(a.kind || "fyi").toUpperCase()))
                              .child(div().text_size(12.5).font_semibold().text_color(p.fg).child(a.short?.title || a.title || a.id))
                          )
                          .when(Boolean(a.short?.line || a.why), (inner) =>
                            inner.child(div().text_size(12).text_color(p.muted).child(a.short?.line || a.why))
                          )
                      )
                    )
                    .children(
                      recentStalls.map((s) =>
                        h_flex()
                          .id(`ov-stall-${s.seq}`)
                          .px(10)
                          .py(7)
                          .rounded(8)
                          .bg(p.bg)
                          .items_center()
                          .justify_between()
                          .gap(8)
                          .cursor_pointer()
                          .hover((st) => st.bg(p.hover))
                          .on_click((_e, cx) => this.jumpToPost(s.seq, cx))
                          .child(div().flex_1().text_size(12).text_color(p.fg2).truncate().child(s.text))
                          .child(
                            div()
                              .flex_none()
                              .px(6)
                              .py(1)
                              .rounded(9)
                              .bg(withAlpha(p.warning, "26"))
                              .font_family(p.mono)
                              .text_size(11)
                              .text_color(p.warning)
                              .child(`#${s.seq}`)
                          )
                      )
                    )
                )
              )
              // Goal card
              .when(Boolean(goal), (el) =>
                el.child(
                  v_flex()
                    .w_full()
                    .p(14)
                    .rounded(12)
                    .bg(p.card)
                    .border(1)
                    .border_color(p.border)
                    .gap(4)
                    .child(div().text_size(10.5).font_semibold().text_color(p.muted).child("GOAL"))
                    .child(div().text_size(15).font_semibold().text_color(p.fg).child(goal.title || ""))
                    .when(Boolean(goal.line), (inner) =>
                      inner.child(div().text_size(13).text_color(p.muted).child(goal.line))
                    )
                    .when(Boolean(this.view?.running_summary), (inner) =>
                      inner.child(div().pt(4).text_size(12.5).text_color(p.fg2).child(this.view.running_summary))
                    )
                    .when(Boolean(this.view?.feedback_ack?.text), (inner) =>
                      inner.child(
                        div()
                          .pt(4)
                          .text_size(11.5)
                          .text_color(p.success)
                          .child(`Last feedback (#${this.view.feedback_ack.through_seq ?? "?"}): ${this.view.feedback_ack.text}`)
                      )
                    )
                )
              )
              // Running tasks card
              .when(runningTasks.length > 0 && !isFinished, (el) =>
                el.child(
                  v_flex()
                    .w_full()
                    .p(14)
                    .rounded(12)
                    .bg(p.card)
                    .border(1)
                    .border_color(p.border)
                    .gap(8)
                    .child(
                      h_flex()
                        .items_center()
                        .gap(8)
                        .child(div().size(8).rounded(4).bg(p.accent))
                        .child(div().text_size(13).font_semibold().text_color(p.fg).child("Running"))
                        .child(div().text_size(12).text_color(p.muted).child(String(runningTasks.length)))
                    )
                    .children(
                      runningTasks.slice(0, 8).map((tk) =>
                        h_flex()
                          .id(`ov-run-${tk.id}`)
                          .w_full()
                          .pt(8)
                          .border_t(1)
                          .border_color(p.line)
                          .items_start()
                          .gap(9)
                          .child(div().mt(2).child(statusDotFor(tk.state)))
                          .child(
                            v_flex()
                              .flex_1()
                              .min_w(0)
                              .gap(2)
                              .child(div().text_size(13).font_semibold().text_color(p.fg).truncate().child(tk.title))
                              .when(Boolean(tk.note), (inner) =>
                                inner.child(div().text_size(12).text_color(p.muted).truncate().child(tk.note))
                              )
                          )
                          .child(
                            h_flex()
                              .flex_none()
                              .gap(4)
                              .children(
                                tk.owners.slice(0, 2).map((owner) =>
                                  div()
                                    .h(20)
                                    .px(7)
                                    .rounded(10)
                                    .bg(p.fill)
                                    .flex()
                                    .items_center()
                                    .text_size(11)
                                    .text_color(p.fg2)
                                    .cursor_pointer()
                                    .hover((s) => s.bg(p.press).text_color(p.fg))
                                    .on_click((_e, cx) => this.openMember(owner, termMap, cx))
                                    .child(`@${owner}`)
                                )
                              )
                          )
                      )
                    )
                )
              )
              // Expandable "N of M tasks done" progress card
              .when(allTasks.length > 0, (el) =>
                el.child(
                  v_flex()
                    .w_full()
                    .rounded(10)
                    .bg(p.card)
                    .border(1)
                    .border_color(p.border)
                    .overflow_hidden()
                    .child(
                      h_flex()
                        .id("ov-prog-toggle")
                        .w_full()
                        .px(12)
                        .py(10)
                        .items_center()
                        .justify_between()
                        .gap(8)
                        .cursor_pointer()
                        .hover((s) => s.bg(p.hover))
                        .on_click((_e, cx) => {
                          this.overviewDoneOpen = !this.overviewDoneOpen;
                          cx.notify();
                        })
                        .child(
                          h_flex()
                            .items_center()
                            .gap(8)
                            .child(statusDotFor(doneTasks.length === allTasks.length ? "done" : "running"))
                            .child(
                              h_flex()
                                .gap(4)
                                .items_center()
                                .child(
                                  div()
                                    .text_size(13)
                                    .font_semibold()
                                    .text_color(p.fg)
                                    .child(`${doneTasks.length} of ${allTasks.length}`)
                                )
                                .child(div().text_size(13).text_color(p.fg2).child("tasks done"))
                            )
                        )
                        .child(
                          h_flex()
                            .items_center()
                            .gap(8)
                            .when(runningTasks.length > 0, (inner) =>
                              inner.child(div().text_size(12).text_color(p.accent).child(`${runningTasks.length} active`))
                            )
                            .child(iconSvg(this.overviewDoneOpen ? "chev-down" : "chev-right", 13, p.faint))
                        )
                    )
                    .when(this.overviewDoneOpen, (inner) =>
                      inner.child(
                        v_flex()
                          .w_full()
                          .px(12)
                          .pb(10)
                          .pt(6)
                          .border_t(1)
                          .border_color(p.line)
                          .gap(6)
                          .when(doneTasks.length === 0, (d) =>
                            d.child(div().text_size(12).text_color(p.muted).child("No tasks completed yet."))
                          )
                          .children(
                            doneTasks.map((tk) =>
                              h_flex()
                                .items_center()
                                .gap(8)
                                .child(statusDotFor("done"))
                                .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(p.fg).child(tk.title))
                                .child(div().text_size(11).text_color(p.muted).child(tk.owners.map((o) => `@${o}`).join(" ")))
                            )
                          )
                          .when(queuedTasks.length > 0, (d) =>
                            d.child(
                              v_flex()
                                .pt(6)
                                .border_t(1)
                                .border_color(p.line)
                                .gap(5)
                                .child(div().text_size(10.5).font_semibold().text_color(p.muted).child(`UP NEXT · ${queuedTasks.length}`))
                                .children(
                                  queuedTasks.map((tk) =>
                                    h_flex()
                                      .items_center()
                                      .gap(8)
                                      .child(statusDotFor("queued"))
                                      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(p.fg2).child(tk.title))
                                      .child(div().text_size(11).text_color(p.muted).child(tk.owners.map((o) => `@${o}`).join(" ")))
                                  )
                                )
                            )
                          )
                      )
                    )
                )
              )
              // Threads
              .when(rawThreads.length > 0, (el) =>
                el.child(
                  v_flex()
                    .w_full()
                    .gap(8)
                    .child(div().text_size(13).font_semibold().text_color(p.fg).child("Threads"))
                    .children(
                      rawThreads.map((th, idx) => {
                        const tid = th.id || `thread-${idx}`;
                        const taskNames = (Array.isArray(th.tasks) ? th.tasks : []).filter((n) => !who || n === who);
                        const wsItems = (Array.isArray(th.workstreams) ? th.workstreams : [])
                          .map((id) => wsById.get(id))
                          .filter(Boolean)
                          .filter((ws) => !who || (ws.owners || []).includes(who));
                        const itemCount = taskNames.length + wsItems.length;
                        const isCollapsed = this.threadCollapsedOverrides.has(tid)
                          ? this.threadCollapsedOverrides.get(tid)
                          : Boolean(th.collapsed);

                        return v_flex()
                          .w_full()
                          .p(12)
                          .rounded(10)
                          .bg(isFinished ? p.bg : p.card)
                          .border(1)
                          .border_color(p.border)
                          .gap(isCollapsed ? 0 : 6)
                          .child(
                            h_flex()
                              .id(`th-hdr-${tid}`)
                              .w_full()
                              .items_center()
                              .justify_between()
                              .gap(8)
                              .cursor_pointer()
                              .on_click((_e, cx) => {
                                this.threadCollapsedOverrides.set(tid, !isCollapsed);
                                cx.notify();
                              })
                              .child(
                                h_flex()
                                  .flex_1()
                                  .min_w(0)
                                  .items_center()
                                  .gap(8)
                                  .child(div().size(8).rounded(4).bg(isFinished ? p.success : p.accent))
                                  .child(div().text_size(13.5).font_semibold().text_color(p.fg).truncate().child(th.title || tid))
                                  .when(isCollapsed && itemCount > 0, (inner) =>
                                    inner.child(div().text_size(11).text_color(p.faint).child(`${itemCount} items`))
                                  )
                              )
                              .child(
                                h_flex()
                                  .flex_none()
                                  .items_center()
                                  .gap(8)
                                  .when(Boolean(th.now), (inner) =>
                                    inner.child(div().text_size(11.5).text_color(p.muted).child(th.now))
                                  )
                                  .child(iconSvg(isCollapsed ? "chev-right" : "chev-down", 13, p.faint))
                              )
                          )
                          .when(!isCollapsed && Boolean(th.goal), (inner) =>
                            inner.child(div().pl(16).text_size(12.5).text_color(p.fg2).child(th.goal))
                          )
                          .when(!isCollapsed && (taskNames.length > 0 || wsItems.length > 0), (inner) =>
                            inner.child(
                              v_flex()
                                .ml(16)
                                .pt(8)
                                .mt(2)
                                .border_t(1)
                                .border_color(p.line)
                                .gap(6)
                                .children(
                                  taskNames.map((mname) => {
                                    const row = memberByName.get(mname);
                                    const st = row?.live?.state || "waiting";
                                    const mapped = isFinished || st === "killed" ? "done" : st === "blocked" ? "blocked" : st === "working" ? "running" : "queued";
                                    return h_flex()
                                      .id(`th-task-${tid}-${mname}`)
                                      .items_center()
                                      .justify_between()
                                      .gap(8)
                                      .cursor_pointer()
                                      .hover((s) => s.bg(p.hover))
                                      .rounded(6)
                                      .px(4)
                                      .py(2)
                                      .on_click((_e, cx) => this.openMember(mname, termMap, cx))
                                      .child(
                                        h_flex()
                                          .flex_1()
                                          .min_w(0)
                                          .items_center()
                                          .gap(8)
                                          .child(statusDotFor(mapped))
                                          .child(div().flex_1().truncate().text_size(12.5).text_color(p.fg2).child(this.plan?.tasks?.[mname] || mname))
                                      )
                                      .child(div().text_size(11).text_color(p.muted).child(`@${mname}`));
                                  })
                                )
                                .children(
                                  wsItems.map((ws) => {
                                    const mapped = ws.state === "done" ? "done" : ws.state === "blocked" || ws.state === "failed" ? "blocked" : ws.state === "queued" ? "queued" : "running";
                                    return h_flex()
                                      .items_center()
                                      .justify_between()
                                      .gap(8)
                                      .px(4)
                                      .py(2)
                                      .child(
                                        h_flex()
                                          .flex_1()
                                          .min_w(0)
                                          .items_center()
                                          .gap(8)
                                          .child(statusDotFor(mapped))
                                          .child(div().flex_1().truncate().text_size(12.5).text_color(p.fg2).child(ws.short?.title || ws.title))
                                      )
                                      .child(
                                        h_flex()
                                          .gap(6)
                                          .items_center()
                                          .when(Boolean(ws.progress), (d) =>
                                            d.child(div().text_size(11).text_color(p.muted).child(`${ws.progress.done}/${ws.progress.total}`))
                                          )
                                          .child(div().text_size(11).text_color(p.muted).child((ws.owners || []).map((o) => `@${o}`).join(" ")))
                                      );
                                  })
                                )
                            )
                          );
                      })
                    )
                )
              )
              // Screenshots timeline
              .when(screenshots.length > 0, (el) =>
                el.child(
                  v_flex()
                    .w_full()
                    .p(12)
                    .rounded(10)
                    .bg(p.card)
                    .border(1)
                    .border_color(p.border)
                    .gap(8)
                    .child(div().text_size(11).font_semibold().text_color(p.muted).child(`PROGRESS SCREENSHOTS (${screenshots.length})`))
                    .children(
                      screenshots.slice(-6).map((shot, idx) =>
                        h_flex()
                          .id(`ov-shot-${shot.seq}-${idx}`)
                          .px(8)
                          .py(6)
                          .rounded(6)
                          .bg(p.bg)
                          .items_center()
                          .justify_between()
                          .gap(8)
                          .cursor_pointer()
                          .hover((s) => s.bg(p.hover))
                          .on_click((_e, cx) => this.jumpToPost(shot.seq, cx))
                          .child(div().font_family(p.mono).text_size(11).text_color(p.accent).child(`#${shot.seq}`))
                          .child(div().flex_1().truncate().text_size(12).text_color(p.fg).child(shot.caption))
                          .child(div().max_w(200).truncate().font_family(p.mono).text_size(10.5).text_color(p.faint).child(shot.path))
                      )
                    )
                )
              )
              // The team filter strip (matching hive.js)
              .when(crew.length > 0, (el) =>
                el.child(
                  v_flex()
                    .w_full()
                    .pt(4)
                    .gap(8)
                    .child(div().text_size(13).font_semibold().text_color(p.fg).child("The team"))
                    .child(
                      h_flex()
                        .flex_wrap()
                        .gap(10)
                        .child(
                          v_flex()
                            .id("ov-who-all")
                            .w(54)
                            .items_center()
                            .gap(4)
                            .cursor_pointer()
                            .on_click((_e, cx) => {
                              this.overviewWho = null;
                              cx.notify();
                            })
                            .child(
                              div()
                                .w(44)
                                .h(44)
                                .rounded(10)
                                .bg(p.fill)
                                .border(who ? 1 : 2)
                                .border_color(who ? p.border : p.fg)
                                .flex()
                                .items_center()
                                .justify_center()
                                .text_size(12)
                                .font_semibold()
                                .text_color(p.fg)
                                .child("All")
                            )
                            .child(div().text_size(11).text_color(who ? p.muted : p.fg).child("All"))
                        )
                        .children(
                          crew.map((r) => {
                            const sel = who === r.name;
                            return v_flex()
                              .id(`ov-who-${r.name}`)
                              .w(54)
                              .items_center()
                              .gap(4)
                              .cursor_pointer()
                              .on_click((_e, cx) => {
                                this.overviewWho = sel ? null : r.name;
                                cx.notify();
                              })
                              .child(
                                div()
                                  .rounded(11)
                                  .border(sel ? 2 : 0)
                                  .border_color(p.fg)
                                  .child(
                                    this.beeTile(p, r.name, {
                                      size: "md",
                                      state: isFinished ? "waiting" : r.live.state,
                                      showDot: !isFinished,
                                    })
                                  )
                              )
                              .child(div().max_w(54).truncate().text_size(11).text_color(sel ? p.fg : p.muted).child(`@${r.name}`));
                          })
                        )
                    )
                )
              )
          )
      );
  }

  // ---------- Raw Tab ----------

  renderRawTab(p) {
    const kinds = [
      { id: "members", label: "members.json" },
      { id: "board", label: "board.jsonl" },
      ...(this.plan ? [{ id: "plan", label: "plan.json" }] : []),
      ...(this.view ? [{ id: "view", label: "view.json" }] : []),
    ];
    if (!kinds.some((k) => k.id === this.rawKind)) this.rawKind = "members";
    const text = this.rawFiles[this.rawKind] || "";
    const fileLabel = kinds.find((k) => k.id === this.rawKind)?.label || "";
    const fullPath = this.selectedDir ? `${this.selectedDir}/${fileLabel}` : fileLabel;
    const lineCount = text ? text.split("\n").filter(Boolean).length : 0;

    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .child(
        h_flex()
          .w_full()
          .flex_none()
          .justify_center()
          .px(16)
          .pt(12)
          .pb(8)
          .child(
            v_flex()
              .w_full()
              .max_w(760)
              .gap(8)
              .child(
                h_flex()
                  .w_full()
                  .items_center()
                  .justify_between()
                  .gap(8)
                  .child(
                    h_flex()
                      .p(2)
                      .gap(2)
                      .rounded(8)
                      .bg(p.fill)
                      .children(
                        kinds.map((k) => {
                          const on = this.rawKind === k.id;
                          return div()
                            .id(`raw-btn-${k.id}`)
                            .h(24)
                            .px(10)
                            .rounded(6)
                            .bg(on ? p.bg : "#00000000")
                            .flex()
                            .items_center()
                            .font_family(p.mono)
                            .text_size(11)
                            .text_color(on ? p.fg : p.muted)
                            .cursor_pointer()
                            .on_click((_e, cx) => {
                              this.rawKind = k.id;
                              cx.notify();
                            })
                            .child(k.label);
                        })
                      )
                  )
                  .child(
                    h_flex()
                      .id("raw-copy")
                      .h(28)
                      .px(8)
                      .gap(6)
                      .rounded(6)
                      .items_center()
                      .cursor_pointer()
                      .hover((s) => s.bg(p.hover))
                      .on_click((_e, cx) => {
                        cx.write_to_clipboard(text);
                        this.rawCopied = true;
                        cx.notify();
                        cx.timer.after(1200, (cx) => {
                          this.rawCopied = false;
                          cx.notify();
                        });
                      })
                      .child(iconSvg("copy", 14, p.muted))
                      .child(div().text_size(12).text_color(p.muted).child(this.rawCopied ? "Copied" : "Copy"))
                  )
              )
              .child(
                h_flex()
                  .w_full()
                  .items_center()
                  .gap(6)
                  .child(div().flex_1().min_w(0).truncate().font_family(p.mono).text_size(11).text_color(p.muted).child(fullPath))
                  .child(
                    div()
                      .flex_none()
                      .text_size(11)
                      .text_color(p.faint)
                      .child(`· ${fmtBytes(text.length)}${this.rawKind === "board" ? ` · ${plural(lineCount, "line")}` : ""}`)
                  )
              )
          )
      )
      .child(
        v_flex()
          .id("raw-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .pb(24)
          .child(
            h_flex()
              .w_full()
              .justify_center()
              .px(16)
              .child(
                div()
                  .w_full()
                  .max_w(760)
                  .p(12)
                  .rounded(8)
                  .bg(p.fill)
                  .font_family(p.mono)
                  .text_size(11.5)
                  .line_height(1.55)
                  .text_color(p.fg2)
                  .child(text || "(empty)")
              )
          )
      );
  }

  // ---------- Empty State (matching AGY App #empty) ----------

  renderEmpty(p) {
    const overlayId = props()?.overlay;
    return v_flex()
      .size_full()
      .relative()
      .items_center()
      .justify_center()
      .p(24)
      .when(Boolean(overlayId), (el) =>
        el.child(
          div()
            .id("empty-close")
            .absolute()
            .top(12)
            .right(12)
            .size(28)
            .rounded(6)
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .hover((s) => s.bg(p.hover))
            .on_click(() => closeOverlay(overlayId))
            .child(iconSvg("close", 15, p.muted))
        )
      )
      .child(
        v_flex()
          .max_w(320)
          .items_center()
          .gap(8)
          .child(svg(`${ICON_BASE}/empty-graph.svg`).size(56).flex_none().text_color(p.faint))
          .child(div().pt(6).text_size(14.5).font_semibold().text_color(p.fg).child("No swarm in this workspace"))
          .child(
            div()
              .text_size(13)
              .line_height(1.55)
              .text_center()
              .text_color(p.muted)
              .child("Swarms started with herdr-swarm appear here automatically, with their board, members and @mention graph.")
          )
          .child(
            h_flex()
              .pt(12)
              .items_center()
              .gap(8)
              .child(
                div()
                  .size(6)
                  .rounded(3)
                  .bg(p.faint)
                  .loop("opacity", { from: 0.35, to: 0.9, period: 2200 })
              )
              .child(div().text_size(12).text_color(p.muted).child("Watching for a swarm"))
          )
      );
  }

  render(cx) {
    const t = theme();
    const p = this.palette(t);

    if (!checking() && herdrWindow()?.visible !== false && !this.lastVisible) {
      this.lastVisible = true;
      this.reloadAll(cx);
    }

    const liveTerms = terminals();
    if (!checking()) {
      const ctx = this.readHerdrContext();
      const ctxChanged = ctx.key !== this.lastContextKey;
      if (ctxChanged) {
        this.lastContextKey = ctx.key;
        this.activeProjectCwd = ctx.cwd;
        this.activeProjectName = ctx.projectName;
      }
      if (ctxChanged && !this.manualPin && this.swarms.length > 0) {
        const target = this.resolveAutoSwarm(ctx, this.swarms, this.latestEntry, liveTerms);
        this.matchedBy = target.matchedBy;
        if (target.dir && target.dir !== this.selectedDir && target.dir !== this.pendingSwitchDir) {
          this.pendingSwitchDir = target.dir;
          cx.spawn(async (cx) => {
            if (this.manualPin || this.pendingSwitchDir !== target.dir) return;
            this.switchSwarm(target.dir, cx, { pin: false });
          });
        }
      }
    }

    const termMap = new Map();
    for (const term of liveTerms) {
      if (term.address) termMap.set(term.address, term);
      if (term.name) termMap.set(term.name, term);
    }

    const memberRows = Object.values(this.members)
      .map((member) => ({
        name: member.name,
        role: member.role || "worker",
        member,
        live: joinLiveState(member, termMap),
      }))
      .sort((a, b) => (ROLE_ORDER[a.role] ?? 9) - (ROLE_ORDER[b.role] ?? 9) || a.name.localeCompare(b.name));

    const nonControlCount = this.messages.filter((m) => !isControl(m)).length;
    const teamCount = memberRows.filter((r) => !isRoleWorker(r.member, this.members) && r.live.state !== "killed").length;
    const blockedCount = memberRows.filter((r) => r.live.state === "blocked" || r.live.state === "error").length;

    const visibleTabIds = [
      ...(this.hasOverview() ? ["overview"] : []),
      "board",
      "members",
      "graph",
      ...(this.showRawTab ? ["raw"] : []),
    ];

    const empty = !this.meta;

    return v_flex()
      .id("swarm-board-root")
      .size_full()
      .min_h(0)
      .bg(p.bg)
      .text_color(p.fg)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (this.typingInput) {
          if (e.key === "escape") {
            this.typingInput = false;
            this.boardSearchInput.blur();
            this.memberSearchInput.blur();
            this.handle.focus();
            cx.stop_propagation();
            cx.notify();
          }
          return;
        }
        if (e.key === "escape") {
          if (this.filtersOpen) {
            this.filtersOpen = false;
            cx.notify();
            return;
          }
          if (props()?.overlay) closeOverlay(props().overlay);
          return;
        }
        if (e.key === "1" || e.key === "2" || e.key === "3" || e.key === "4" || e.key === "5") {
          const idx = Number(e.key) - 1;
          if (visibleTabIds[idx]) {
            this.activeTab = visibleTabIds[idx];
            this.tabChosen = true;
            if (this.activeTab === "board" && this.followMode) {
              cx.timer.after(30, () => this.scrollFeedToLatest());
            }
            cx.notify();
          }
          return;
        }
        if (e.key === "/") {
          if (this.activeTab === "board") this.boardSearchInput.focus();
          else if (this.activeTab === "members") this.memberSearchInput.focus();
          return;
        }
        if (e.key === "r") {
          this.reloadAll(cx);
          return;
        }
        if (this.activeTab === "graph" && !empty) {
          const total = this.graphMessages().length;
          const cur = this.replayIdx === null ? total : this.replayIdx;
          if (e.key === "space" || e.key_char === " ") {
            this.toggleReplay(cx);
          } else if (e.key === "left") {
            this.seekReplay(cur - 1, cx);
          } else if (e.key === "right") {
            this.seekReplay(cur + 1, cx);
          } else if (e.key === "l") {
            this.goLive(cx);
          }
        }
      })
      .when(empty, (el) => el.child(this.renderEmpty(p)))
      .when(!empty, (el) =>
        el
          .child(this.renderHeader(p, { postCount: nonControlCount, teamCount, blockedCount }))
          .when(this.activeTab === "overview", (inner) => inner.child(this.renderOverviewTab(p, memberRows, termMap)))
          .when(this.activeTab === "board", (inner) => inner.child(this.renderBoardTab(p, memberRows, termMap)))
          .when(this.activeTab === "members", (inner) => inner.child(this.renderMembersTab(p, memberRows, termMap)))
          .when(this.activeTab === "graph", (inner) => inner.child(this.renderGraphTab(p, memberRows, termMap)))
          .when(this.activeTab === "raw", (inner) => inner.child(this.renderRawTab(p)))
      );
  }
}
