// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0
//
// Replay Theater: records the file edits Claude makes in a turn, then lets you
// step through them in a pane, one diff at a time.
//
// Claude Code 2.1.280 function hooks. Load with --plugin-dir.
//
// Changed by Ben AI (2026-10): added the /mods switchboard support below
// (turn off and hide via ~/.claude/mods/switches.json). The rest is Anthropic's original.

import { claudeDirOf, findPaths, mkdirs, removeFile } from "./platform";

const PANE_ID = "replay-theater";
const MAX_DIFF_LINES = 12; // the band above the prompt only; the pane shows every line
// Rows kept free around the code. The app reports fewer rows than the panel
// really has, so this is set from what fills it on screen.
const CHROME_ROWS = 4;
const DEFAULT_ROOM = 40; // if the app does not say how tall the pane is
const MAX_LCS_LINES = 400;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit"]);

// Module state. `pending` fills during a turn; `replay` is the last finished
// turn's steps, the ones the pane shows.
const state = { pending: [], replay: [], index: 0, top: 0, opening: false, isOpen: false, inBand: false, turns: 0 };

// The /mods switchboard turns this mod off in every chat with switches.json.
// "replay-theater:hidden": true in the same file hides the hint band and closes the pane.
const NAME = "replay-theater";
const HIDE_KEY = `${NAME}:hidden`;
const POLL_MS = 3000;
const sw = { off: false, hidden: false, sid: "" };

// The config folder is CLAUDE_CONFIG_DIR, else ~/.claude, on Mac, Windows and Linux (./platform).
const switchesPath = ($) => `${claudeDirOf($)}/mods/switches.json`;

async function readSwitches($) {
  const path = switchesPath($);
  if (!(await $.fs.exists(path))) return {};
  const json = JSON.parse(String(await $.fs.read(path)));
  return json && typeof json === "object" && !Array.isArray(json) ? json : {};
}

async function readSwitch($) {
  let nowOff = sw.off, nowHidden = sw.hidden;
  try {
    const json = await readSwitches($);
    nowOff = json[NAME] === false;
    nowHidden = json[HIDE_KEY] === true;
  } catch { /* a broken or missing file changes nothing */ }
  if (nowOff === sw.off && nowHidden === sw.hidden) return;
  const closing = (nowOff && !sw.off) || (nowHidden && !sw.hidden);
  sw.off = nowOff;
  sw.hidden = nowHidden;
  if (closing && state.isOpen) {
    state.isOpen = false;
    state.inBand = false;
    await Promise.resolve($.ui.close({ id: PANE_ID })).catch(() => undefined);
  }
  $.ui.invalidate("ui.render");
}

// Read, change, write the whole file, so every chat sees the choice within 3 s.
async function setHidden($, value) {
  try {
    const json = await readSwitches($).catch(() => ({}));
    if (value) json[HIDE_KEY] = true;
    else delete json[HIDE_KEY];
    await mkdirs($, `${claudeDirOf($)}/mods`);
    await $.fs.write(switchesPath($), `${JSON.stringify(json, null, 2)}\n`);
  } catch { /* the in-memory flag still changes */ }
  sw.hidden = value;
}

// The /mods switchboard asks for the pane by leaving an empty file for this chat.
async function checkOpen($) {
  if (!sw.sid) return;
  const path = `${claudeDirOf($)}/mods/.open-${NAME}-${sw.sid}`;
  try {
    if (!(await $.fs.exists(path))) return;
    await removeFile($, path);
    if (sw.off) return;
    const opened = await openReplay($);
    if (!opened) $.ui.toast("Replay Theater: no edits in the last turn yet.");
  } catch { /* try again on the next poll */ }
}

async function poll($) {
  await readSwitch($);
  await checkOpen($);
}

function relPath(cwd, path) {
  if (!path) return "(unknown file)";
  if (cwd && path.startsWith(cwd + "/")) return path.slice(cwd.length + 1);
  return path;
}

function splitLines(text) {
  if (text === undefined || text === null || text === "") return [];
  const lines = String(text).split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

// A line diff. Small inputs get an LCS diff, so unchanged lines show as
// context; large ones fall back to all-removed then all-added.
// Gives each row its line number in the file: the new file's, or the old one's
// for a removed line.
function numbered(rows, at) {
  let before = at, after = at;
  for (const r of rows) {
    if (r.op === "-") r.n = before++;
    else { r.n = after++; if (r.op === " ") before++; }
  }
  return rows;
}

function diffLines(oldText, newText, at = 1) {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (a.length > MAX_LCS_LINES || b.length > MAX_LCS_LINES) {
    return numbered([...a.map((t) => ({ op: "-", t })), ...b.map((t) => ({ op: "+", t }))], at);
  }
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ op: " ", t: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ op: "-", t: a[i++] });
    else out.push({ op: "+", t: b[j++] });
  }
  while (i < n) out.push({ op: "-", t: a[i++] });
  while (j < m) out.push({ op: "+", t: b[j++] });
  return trimContext(numbered(out, at));
}

// Keep one line of context around each change, so a long file's Write shows
// the changed lines, not the whole file.
function trimContext(lines) {
  if (!lines.some((l) => l.op !== " ")) return lines.slice(0, MAX_DIFF_LINES);
  const keep = lines.map((l, k) =>
    l.op !== " " || lines[k - 1]?.op && lines[k - 1].op !== " " || lines[k + 1]?.op && lines[k + 1].op !== " ");
  const out = [];
  let skipped = false;
  lines.forEach((l, k) => {
    if (keep[k]) { if (skipped && out.length) out.push({ op: "~", t: "⋯" }); out.push(l); skipped = false; }
    else skipped = true;
  });
  return out;
}

function countChanges(diff) {
  let add = 0, del = 0;
  for (const l of diff) { if (l.op === "+") add++; else if (l.op === "-") del++; }
  return { add, del };
}

// Turns one tool call into one or more steps.
async function stepsFor($, e) {
  let cwd = "";
  try { cwd = await $.session.cwd(); } catch { /* keep the full path */ }
  const file = relPath(cwd, e.file_path);
  const path = e.file_path;
  if (e.tool === "Edit" || (e.tool === "MultiEdit" && Array.isArray(e.edits))) {
    let before = "";
    try { before = (await $.fs.read(path)).replace(/\r\n/g, "\n"); } catch { /* numbers then start at 1 */ }
    const lineOf = (text) => {
      const i = text ? before.indexOf(text.replace(/\r\n/g, "\n")) : -1;
      return i < 0 ? 1 : before.slice(0, i).split("\n").length;
    };
    const edits = e.tool === "Edit" ? [e] : e.edits;
    return edits.map((ed, k) => ({
      tool: e.tool, file, path, diff: diffLines(ed.old_string, ed.new_string, lineOf(ed.old_string)),
      note: e.tool === "MultiEdit" ? `edit ${k + 1} of ${edits.length}` : e.replace_all ? "replace all" : "",
    }));
  }
  if (e.tool === "Write") {
    let before = "";
    let isNew = true;
    try {
      if (e.file_path && (await $.fs.exists(e.file_path))) {
        before = await $.fs.read(e.file_path);
        isNew = false;
      }
    } catch { /* unreadable: show it as a new file */ }
    return [{ tool: "Write", file, path, diff: diffLines(before, e.content), note: isNew ? "new file" : "rewrite" }];
  }
  return [];
}

function hintText() {
  const n = state.replay.length;
  return `▶ Replay: ${n} edit${n === 1 ? "" : "s"} (press r)`;
}

// The app has no call that pulls the Plugin tab forward, but it shows once the
// tabs in front of it are closed. They come back when reopened; shells and
// pages keep running. In the app's layout the Plugin tab is the pane "other".
const CLOSABLE = new Set(["diff", "file", "terminal", "tasks", "plan", "artifact", "preview"]);

function tabsOf(ran) {
  let value = ran.text ?? ran.result;
  if (Array.isArray(value)) value = value[0]?.text;
  if (typeof value === "string") value = JSON.parse(value);
  return (value?.tabs || []).filter((t) => !t.place); // not the floating windows
}

async function raisePluginTab($) {
  const closed = [];
  try {
    while (closed.length < CLOSABLE.size) {
      const ran = await $.tool.call({ tool: "mcp__ccd_view__get_layout" });
      if (ran.deny !== undefined || ran.isError) break;
      const tabs = tabsOf(ran);
      if (tabs.some((t) => t.pane === "other" && t.shown)) break;
      const front = tabs.find((t) => t.shown && CLOSABLE.has(t.pane) && !closed.includes(t.pane));
      if (!front) break;
      const shut = await $.tool.call({ tool: "mcp__ccd_view__close_pane", pane: front.pane });
      if (shut.deny !== undefined || shut.isError) break;
      closed.push(front.pane);
    }
  } catch { /* no such tools here: the pane is open, only not in front */ }
  if (closed.length) $.ui.toast(`Replay Theater: closed ${closed.join(", ")} to show the replay.`);
}

async function openReplay($) {
  if (!state.replay.length) return false;
  state.index = 0;
  state.top = 0;
  state.isOpen = true;
  state.opening = true;
  // The pane only takes the keyboard while nothing else holds it. Hide the
  // band first (it held the keys if its button was pressed), then open.
  $.ui.invalidate("ui.render");
  await $.clock.sleep(200);
  const rows = DEFAULT_ROOM;
  const placed = await $.ui.open({ id: PANE_ID, title: "Replay Theater", focus: true, closeOnEscape: true, rows, columns: 58 });
  // No room for a pane (a narrow terminal): draw the replay in the band.
  state.inBand = placed?.isPlaced === false;
  state.opening = false;
  $.ui.invalidate("ui.render");
  if (!state.inBand) await raisePluginTab($);
  return true;
}

// Cuts each diff line into rows of at most `width` characters, so one row on
// screen is one row here and the box keeps its height at any panel width.
function rowsOf(lines, gutter, width) {
  let line = 0; // which diff line a row belongs to; a gap is not one
  return lines.flatMap((l) => {
    const at_ = l.op === "~" ? line : ++line;
    const text = l.t.replace(/\t/g, "  ");
    const mark = l.op === "~" ? " " : l.op;
    const size = Math.max(20, width - gutter - 3);
    const parts = [];
    let at = 0;
    while (text.length - at > size) {
      // Break at the last space that fits, else mid-word.
      const space = text.lastIndexOf(" ", at + size);
      const end = space > at + size / 2 ? space + 1 : at + size;
      parts.push(text.slice(at, end));
      at = end;
    }
    parts.push(text.slice(at));
    return parts.map((part, k) => ({
      op: l.op,
      line: at_,
      t: k === 0 ? `${String(l.n || "").padStart(gutter)} ${mark} ${part}` : `${" ".repeat(gutter + 3)}${part}`,
    }));
  });
}

// Opens the changed file in the app's Files pane, at its first changed line.
// A file outside the session's folders is shown in Explorer instead.
async function openFile($, step) {
  if (!step.path) return;
  const line = step.diff.find((l) => l.op === "+" || l.op === "-")?.n || 1;
  const show = async () => {
    try {
      const ran = await $.tool.call({ tool: "mcp__ccd_view__show_pane", pane: "file", path: step.path, line, keep: true });
      if (ran.deny !== undefined || ran.isError) return null;
      return ran.text ?? String(ran.result ?? "");
    } catch { return null; }
  };
  let said = await show();
  // The app keeps the clicked tab in front: step aside, then ask again.
  if (said !== null && /stays in front/i.test(said)) {
    state.isOpen = false;
    await $.ui.close({ id: PANE_ID });
    said = await show();
    $.ui.toast("Replay Theater: closed for the file. /replay brings it back.");
  }
  if (said === null) {
    const isWindows = /^[A-Za-z]:/.test(step.path);
    if (isWindows) {
      await $.process.run(["explorer.exe", `/select,${step.path.replace(/\//g, "\\")}`]).catch(() => undefined);
      $.ui.toast("Replay Theater: outside the session's folders, shown in Explorer.");
    } else $.ui.toast(`Replay Theater: could not open ${step.path}`);
  }
}

// The replay view: one step at a time. Drawn in the Pane, or in the band
// above the prompt when the surface can't place a pane.
function replayView($, e, inBand) {
    const { Box, Text, Button } = $.ui.resolve(e);
    const total = state.replay.length;
    if (!total) return Text({ dimColor: true, children: "No edits to replay." });
    const k = Math.max(0, Math.min(state.index, total - 1));
    const step = state.replay[k];
    const width = Math.max(40, (e.props?.bodyColumns || e.bodyColumns || 100) - 2);
    const { add, del } = countChanges(step.diff);
    const maxDiff = Math.max(3, Math.min(MAX_DIFF_LINES, (e.maxRows || 20) - 7));
    // The pane holds as many rows as it is tall; a short change makes a short box.
    const room = Math.max(5, (e.props?.scroll?.bodyRows || DEFAULT_ROOM) - CHROME_ROWS);
    const gutter = String(Math.max(1, ...step.diff.map((l) => l.n || 0))).length;
    // The band cuts long lines; the pane splits them so all of the code can be read.
    const all = inBand
      ? step.diff.slice(0, maxDiff).map((l) => ({ op: l.op, t: `${String(l.n || "").padStart(gutter)} ${l.op === "~" ? " " : l.op} ${l.t}`.slice(0, width) }))
      : rowsOf(step.diff, gutter, width);
    const from = inBand ? 0 : Math.max(0, Math.min(state.top, all.length - room));
    const to = inBand ? all.length : Math.min(all.length, from + room);
    const shown = all.slice(from, to);
    const scrolls = !inBand && all.length > room;

    const diffRows = shown.map((l, n) => {
      const color = l.op === "+" ? "green" : l.op === "-" ? "red" : undefined;
      return Text({ key: `d${n}`, color, dimColor: l.op === " " || l.op === "~",
        wrap: inBand ? "truncate-end" : "wrap", children: l.t || " " });
    });
    if (inBand && step.diff.length > maxDiff) diffRows.push(Text({ key: "more", dimColor: true, children: `  … ${step.diff.length - maxDiff} more lines` }));
    if (!shown.length) diffRows.push(Text({ key: "empty", dimColor: true, children: "  (no line changes)" }));

    // The step list: one cell per step, the current one highlighted.
    const strip = state.replay.map((s, n) =>
      Text({ key: `s${n}`, inverse: n === k, color: n === k ? "cyan" : undefined, dimColor: n !== k, children: ` ${n + 1} ` }));

    const go = (to) => { state.index = Math.max(0, Math.min(to, total - 1)); state.top = 0; $.ui.invalidate("ui.render"); };
    const scroll = (by) => { state.top = Math.max(0, from + by * Math.max(1, to - from - 2)); $.ui.invalidate("ui.render"); };
    const close = () => {
      state.isOpen = false;
      if (!state.inBand) $.ui.close({ id: PANE_ID });
      state.inBand = false;
      $.ui.invalidate("ui.render");
    };

    // Up, Down, Prev and Next are one size and stand in two columns. A Button
    // takes no width, so each sits in a box of one width and its label is padded.
    const even = (button) => Box({ flexDirection: "column", width: 14, children: [button] });
    const pad = (label) => label + "\u2007".repeat(Math.max(0, 6 - label.length));

    return Box({
      flexDirection: "column", borderStyle: "round", borderColor: "magenta", paddingX: 1,
      children: [
        Box({ flexDirection: "row", justifyContent: "space-between", children: [
          Text({ bold: true, color: "magenta", children: "▶ Replay Theater" }),
          Text({ bold: true, children: `step ${k + 1} of ${total}` }),
        ] }),
        Box({ flexDirection: "row", children: strip }),
        Text({ bold: true, color: "cyan", wrap: "truncate-start", children: step.file }),
        Box({ flexDirection: "row", gap: 2, children: [
          Text({ dimColor: true, children: `${step.tool}${step.note ? " · " + step.note : ""}` }),
          Text({ color: "green", children: `+${add}` }),
          Text({ color: "red", children: `-${del}` }),
        ] }),
        Box({ flexDirection: "column", marginTop: 1, mono: true, children: diffRows }),
        ...(scrolls ? [Box({ flexDirection: "row", gap: 2, marginTop: 1, children: [
          even(Button({ key: "up", label: pad("▲ Up"), hotkey: "k", onPress: () => scroll(-1) })),
          even(Button({ key: "down", label: pad("▼ Down"), hotkey: "j", onPress: () => scroll(1) })),
          Text({ dimColor: true, children: `lines ${shown[0]?.line || 1}-${shown[shown.length - 1]?.line} of ${step.diff.filter((l) => l.op !== "~").length}` }),
        ] })] : []),
        // The buttons close the box. In the pane Escape closes it; the band
        // has no such key, so only the band keeps a Close button.
        Box({ flexDirection: "row", gap: 2, marginTop: 1, children: [
          even(Button({ key: "prev", label: pad("◀ Prev"), hotkey: "p", onPress: () => go(k - 1) })),
          even(Button({ key: "next", label: pad("Next ▶"), hotkey: "n", autoFocus: true, onPress: () => go(k + 1) })),
          Button({ key: "open-file", label: "Open file", hotkey: "o", onPress: () => openFile($, step) }),
          ...(inBand ? [Button({ key: "close", label: "Close", hotkey: "c", onPress: close })] : []),
        ] }),
      ],
    });
}

export function register(on, options) {
  // Slash command: /replay opens the pane.
  on("session.start", async ($, e, next) => {
    const r = await next(e);
    try {
      await findPaths($);
      sw.sid = await $.session.id();
      await $.command.register({ name: "replay", description: "Replay Theater: step through the last turn's file edits" });
      await poll($).catch(() => undefined);
      $.clock.every(POLL_MS, () => { void poll($).catch(() => undefined); });
    } catch { /* the mod still records */ }
    return r;
  });

  on("command.run", { command: "replay" }, async ($, e) => {
    if (sw.off) return { text: "Replay Theater is off. Turn it on with /mods." };
    if (sw.hidden) await setHidden($, false);
    const opened = await openReplay($);
    return { text: opened ? `Replay Theater: ${state.replay.length} edits` : "Replay Theater: no edits in the last turn." };
  });

  // Record each edit, then let it run. Never blocks the call.
  on("tool.call", async ($, e, next) => {
    if (!sw.off && EDIT_TOOLS.has(e.tool)) {
      try {
        const steps = await stepsFor($, e);
        state.pending.push(...steps);
      } catch { /* recording must never stop the edit */ }
    }
    return next(e);
  });

  on("turn.start", ($, e, next) => {
    if (!e.agentId) state.pending = [];
    return next(e);
  });

  // At the end of a main-loop turn, the pending edits become the replay.
  on("turn.complete", async ($, e, next) => {
    const r = await next(e);
    if (sw.off || e.agentId || !state.pending.length) return r;
    state.replay = state.pending;
    state.pending = [];
    state.index = 0;
    state.turns++;
    $.ui.invalidate("ui.render");
    return r;
  });

  // The band above the prompt: the hint and a button that opens the pane.
  // Local change (Ben AI, 2026-10-16): draw the other mods' bands first, so
  // this band sits under them instead of replacing them.
  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (sw.off || sw.hidden) return next(e);
    if (state.isOpen && state.inBand) return replayView($, e, true);
    if (!state.replay.length || state.opening) return next(e);
    const rest = await next(e);
    const { Box, Text, Button } = $.ui.resolve(e);
    // The hint and its button on the left, Hide at the far right. Hide holds in
    // every chat, like the other mods' Hide: /replay or /mods brings it back.
    const hide = async () => { await setHidden($, true); $.ui.invalidate("ui.render"); };
    const band = Box({
      key: "replay-band", flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 2, paddingLeft: 1,
      children: [
        Box({ flexDirection: "row", gap: 2, children: [
          Text({ color: "magenta", bold: true, children: hintText() }),
          Button({ key: "open-replay", label: "Replay", hotkey: "r", onPress: () => openReplay($) }),
        ] }),
        Button({ key: "hide-replay", label: "Hide", role: "dismiss", onPress: hide }),
      ],
    });
    return rest ? Box({ flexDirection: "column", children: [rest, band] }) : band;
  });

  // The pane.
  on("ui.render", { component: "Pane" }, ($, e, next) => {
    if (e.requestId !== PANE_ID || sw.off) return next(e);
    return replayView($, e, false);
  });

  // The person closed the pane (Escape): keep our flag in step.
  on("ui.close", ($, e, next) => {
    if (e.id === PANE_ID || e.requestId === PANE_ID) state.isOpen = false;
    $.ui.invalidate("ui.render");
    return next(e);
  });
}
