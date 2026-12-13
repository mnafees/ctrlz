// `ctrlz watch`: a live view of the Archil sandboxes behind ctrlz and of what is being done to them.
// The tree is polled from Archil; the activity feed is read from the events file that every
// ctrlz process (CLI, agent, MCP server) appends to.
import { readFileSync } from "node:fs";
import * as ctrlz from "./ctrlz.ts";

type Row = Awaited<ReturnType<typeof ctrlz.list>>[number];
type Event = { t: number; id: string; what: string; ms?: number; ok?: boolean; note?: string };

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
};
const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const fit = (s: string, width: number) => (s.length > width ? s.slice(0, Math.max(0, width - 1)) + "…" : s.padEnd(width));

/** The sandbox tree: each branch under the branch (or branch@step) it was forked from. */
function tree(rows: Row[], width: number): string[] {
  const branches = rows.filter((r) => r.kind === "branch");
  const snaps = (name: string) => rows.filter((r) => r.kind === "snapshot" && r.name.startsWith(`${name}@`));
  const kids = (name: string) => branches.filter((b) => b.from === name || b.from.startsWith(`${name}@`));
  const out: string[] = [];
  const walk = (b: Row, prefix: string, last: boolean, root: boolean) => {
    const dot = b.status === "running" ? c.green("●") : b.status === "paused" ? c.dim("◌") : c.yellow("◍");
    const lead = root ? "" : prefix + (last ? "└─ " : "├─ ");
    const from = b.from && !root ? `from ${b.from}` : "";
    const marks = snaps(b.name).map((s) => s.name.slice(b.name.length));
    const left = fit(b.name, Math.max(8, 30 - lead.length));
    const rest = fit(`${b.status.padEnd(9)} ${from.padEnd(22)} ${marks.length ? `snapshots ${marks.join(" ")}` : ""}`, Math.max(0, width - 34));
    out.push(` ${c.dim(lead)}${dot} ${c.bold(left)} ${c.dim(rest)}`);
    const children = kids(b.name);
    children.forEach((k, i) => walk(k, root ? "" : prefix + (last ? "   " : "│  "), i === children.length - 1, false));
  };
  // Roots: main, plus any branch whose parent is gone.
  const roots = branches.filter((b) => !b.from || !branches.some((p) => p.name === b.from.split("@")[0]));
  roots.forEach((r) => walk(r, "", true, true));
  return out;
}

/** The activity feed: start and end lines for the same id are merged into one entry. */
function activity(width: number, height: number, tick: number): string[] {
  let lines: string[];
  try {
    lines = readFileSync(ctrlz.EVENTS, "utf8").split("\n").filter(Boolean);
  } catch {
    return [c.dim("   nothing yet")];
  }
  const byId = new Map<string, Event>();
  for (const line of lines) {
    try {
      const e = JSON.parse(line) as Event;
      byId.set(e.id, { ...byId.get(e.id), ...e, t: byId.get(e.id)?.t ?? e.t });
    } catch {
      // a line still being written
    }
  }
  // Each entry is one or more screen lines. Fill the pane from the newest entry backwards.
  const out: string[] = [];
  for (const e of [...byId.values()].reverse()) {
    const entry = render(e, width, tick);
    if (out.length + entry.length > height) break;
    out.unshift(...entry);
  }
  return out;
}

/** Break text into lines of at most `width` characters, at spaces where possible. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    let rest = word;
    while ((line ? line.length + 1 : 0) + rest.length > width) {
      if (line) {
        lines.push(line);
        line = "";
      } else {
        lines.push(rest.slice(0, width)); // a single word longer than the line
        rest = rest.slice(width);
      }
    }
    line = line ? `${line} ${rest}` : rest;
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

/** One feed entry: the operation, wrapped, with its duration at the end of the first line. */
function render(e: Event, width: number, tick: number): string[] {
  const time = new Date(e.t).toTimeString().slice(0, 8);
  const low = e.what.startsWith("archil "); // an Archil API call made on behalf of the operation above it
  const running = e.ok === undefined;
  // An operation with no end line for 5 minutes belonged to a process that died.
  const stale = running && Date.now() - e.t > 300_000;
  const mark = stale ? c.dim("?") : running ? c.cyan(SPIN[tick % SPIN.length]!) : e.ok ? c.green("✓") : c.red("✗");
  const took = running ? (stale ? "" : `${((Date.now() - e.t) / 1000).toFixed(1)} s`) : `${e.ms} ms`;
  const failed = e.ok === false;
  const tail = [!failed && e.note, took].filter(Boolean).join("  ");
  const indent = low ? 3 : 0;
  const gutter = 12 + indent; // " HH:MM:SS ✓ " plus the indent of an Archil call
  const room = Math.max(20, width - gutter - tail.length - 2);
  const tint = (t: string) => (low ? c.dim(t) : t);
  const [first = "", ...more] = wrap(e.what, room);
  const lines = [` ${c.dim(time)} ${mark} ${" ".repeat(indent)}${tint(first.padEnd(room))} ${c.dim(tail)}`];
  for (const l of more) lines.push(" ".repeat(gutter) + tint(l));
  // An error gets its full message underneath, not squeezed in beside the duration.
  if (failed && e.note) for (const l of wrap(e.note, Math.max(20, width - gutter - 1))) lines.push(" ".repeat(gutter) + c.red(l));
  return lines;
}

export async function watch() {
  let rows: Row[] = [];
  let error = "";
  let tick = 0;
  const poll = async () => {
    try {
      rows = await ctrlz.list();
      error = "";
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  };
  const draw = () => {
    const width = process.stdout.columns ?? 100;
    const height = process.stdout.rows ?? 30;
    const running = rows.filter((r) => r.status === "running").length;
    const paused = rows.filter((r) => r.status === "paused").length;
    const title = ` ${c.bold("ctrlz")}  ${c.dim(`${process.env.ARCHIL_REGION ?? ""}   ${running} running · ${paused} paused   q to quit`)}`;
    const top = rows.length ? tree(rows, width) : [c.dim(error ? `   ${error}` : "   no sandboxes. Run: ctrlz init seed.sql")];
    const head = [title, "", c.dim(" ARCHIL SANDBOXES"), ...top, "", c.dim(" ACTIVITY")];
    const body = activity(width, Math.max(3, height - head.length - 1), tick++);
    // Home the cursor, clear each line as it is rewritten, then clear whatever is left below.
    process.stdout.write("\x1b[H" + [...head, ...body].map((l) => l + "\x1b[K").join("\n") + "\x1b[J");
  };

  process.stdout.write("\x1b[?1049h\x1b[?25l"); // alternate screen, hide cursor
  const restore = () => process.stdout.write("\x1b[?25h\x1b[?1049l");
  await poll();
  const drawing = setInterval(draw, 120);
  const polling = setInterval(poll, 2000);
  await new Promise<void>((resolve) => {
    process.on("SIGINT", resolve);
    process.on("SIGTERM", resolve);
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true).resume();
      process.stdin.on("data", (key) => (key[0] === 0x71 || key[0] === 0x03) && resolve()); // q or ctrl-c
    }
  });
  clearInterval(drawing);
  clearInterval(polling);
  if (process.stdin.isTTY) process.stdin.setRawMode(false).pause();
  restore();
}
