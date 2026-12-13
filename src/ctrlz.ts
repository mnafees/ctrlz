// ctrlz core. A database is an Archil sandbox running Postgres on its root disk.
//   branch   = a fork of that sandbox (Archil checkpoints and branches the disk, and carries memory along)
//   snapshot = a paused fork, taken automatically before a branch changes, named <branch>--<step>
// Sandboxes named ctrlz-* are the registry. Per-database state lives on the database's own disk,
// in /var/lib/ctrlz, so every fork and snapshot carries the state that matches its data:
//   log/NNNNNN.sql  each statement that changed the database, in order ("steps")
//   snap            the step the latest snapshot was taken at
//   base            (branches) the step main was at when the branch left it
//   dirty           a failed statement committed part of its work; the log no longer describes the data
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as archil from "disk";
import type { Sandbox } from "disk";

// Sandbox name prefix. The test suite sets its own so it never touches a real main.
const PREFIX = process.env.CTRLZ_PREFIX ?? "ctrlz-";
const DIR = "/var/lib/ctrlz";
const PG = `export PATH=/usr/lib/postgresql/17/bin:$PATH PGDATA=${DIR}/pgdata; cd ${DIR} 2>/dev/null;`;
const START = "gosu postgres pg_ctl -D $PGDATA -l /tmp/pg.log -w start >/dev/null";
const PSQL = "psql -X -U postgres -d app -v ON_ERROR_STOP=1";
const MAX_OUTPUT = 4096;

// Runs inside the sandbox for every statement on a writable database. It asks Postgres whether the
// statement changed anything, by comparing two things before and after:
//   the last committed transaction id   moves when any transaction that wrote something commits
//   a fingerprint of all sequences      nextval/setval change data without a transaction id
// On success, a change means: record the statement as the next step.
// On failure, a moved transaction id means part of the statement committed before the error.
// Background writes (autovacuum) can only cause a harmless extra step, never a missed one.
// (The WAL position is not usable here: checkpoints move it during plain reads.)
const FINGERPRINT =
  "select coalesce((select xid::text from pg_last_committed_xact()), '-') || ' ' || " +
  "coalesce((select md5(string_agg(schemaname || '.' || sequencename || '=' || coalesce(last_value::text, ''), ',' " +
  "order by schemaname, sequencename)) from pg_sequences), '-')";
const TRACKED = [
  `q() { psql -X -U postgres -d app -Atc "${FINGERPRINT}"; }`,
  `a=$(q); ${PSQL} -c "$SQL" 2>&1; rc=$?; b=$(q); s=0`,
  "if [ $rc -eq 0 ]; then",
  '  if [ "$a" != "$b" ]; then s=$(( $(ls log | wc -l) + 1 )); printf \'%s\' "$SQL" > log/$(printf \'%06d\' $s).sql; fi',
  '  echo; echo "#ctrlz $s"',
  'elif [ "${a% *}" != "${b% *}" ]; then',
  "  touch dirty",
  '  echo "ctrlz: part of this statement was committed before the error, so this branch can no longer be promoted. Create a new branch from an earlier step of it."',
  "fi",
  "exit $rc",
].join("\n");

const ms = (t: number) => Math.round(performance.now() - t);

function checkName(name: string) {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 40)
    throw new Error(`bad branch name "${name}": use a-z and 0-9, separated by single dashes`);
}

// Activity feed for `ctrlz watch`: one JSON line when something starts, one when it ends.
// Any process using this module (CLI, agent, MCP server) appends to the same file.
export const EVENTS = fileURLToPath(new URL("../.ctrlz/events.jsonl", import.meta.url));
try {
  mkdirSync(dirname(EVENTS), { recursive: true });
} catch {
  // best-effort, like the feed itself
}
/** Start a fresh activity feed. */
export const resetFeed = () => writeFileSync(EVENTS, "");
let seq = 0;
function emit(event: Record<string, unknown>) {
  try {
    appendFileSync(EVENTS, JSON.stringify({ t: Date.now(), ...event }) + "\n");
  } catch {
    // The feed is best-effort; a missing or unwritable file must never fail a database operation.
  }
}
async function traced<R>(what: string, fn: () => Promise<R>, note?: (result: R) => string | undefined): Promise<R> {
  const id = `${process.pid}-${++seq}`;
  const t = performance.now();
  emit({ id, what });
  try {
    const result = await fn();
    emit({ id, what, ms: ms(t), ok: true, note: note?.(result) });
    return result;
  } catch (e) {
    emit({ id, what, ms: ms(t), ok: false, note: (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200) });
    throw e;
  }
}
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 400);

// One operation at a time. Forking pauses the source, and steps are numbered by counting files,
// so two operations on the same database must never interleave (agents issue tool calls in parallel).
let queue: Promise<unknown> = Promise.resolve();
function locked<A extends unknown[], R>(
  fn: (...args: A) => Promise<R>,
  describe?: (...args: A) => string, // given for operations worth showing in the activity feed
  note?: (result: R) => string | undefined,
) {
  return (...args: A): Promise<R> => {
    const run = queue
      .then(() => parking)
      .then(() => (describe ? traced(describe(...args), () => fn(...args), note) : fn(...args)));
    queue = run.catch(() => {});
    return run;
  };
}

// The latest snapshot, still booting and being paused in the background. Every operation waits
// for it first, so it overlaps with the caller's thinking time instead of adding to each statement.
let parking: Promise<void> = Promise.resolve();

/** Wait until every snapshot is paused. Call before the process exits. */
export const settle = locked(async () => {});

const sleep = (t: number) => new Promise((r) => setTimeout(r, t));

/** Wait for a sandbox that is starting or resuming; resume it if it was left paused. */
async function awaitRunning(sb: Sandbox) {
  for (const deadline = Date.now() + 120_000; sb.status !== "running"; await sb.refresh()) {
    if (sb.status === "paused") await sb.resume();
    else if (sb.status !== "pending") throw new Error(`${sb.name} is ${sb.status}${sb.exitReason ? `: ${sb.exitReason}` : ""}`);
    else if (Date.now() > deadline) throw new Error(`${sb.name} did not start within 2 minutes`);
    else await sleep(150);
  }
}

async function sh(sb: Sandbox, cmd: string, env: Record<string, string> = {}) {
  const r = await sb.exec(`${PG} ${cmd}`, { env });
  if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout).trim() || `exit ${r.exitCode}`);
  return r.stdout.trim();
}

async function find(name: string): Promise<Sandbox | undefined> {
  return (await archil.listSandboxes({ name: PREFIX + name }))[0];
}

/** The running sandbox for a database. Resumes or restarts it if a timeout paused or stopped it. */
async function up(name: string): Promise<Sandbox> {
  checkName(name);
  const sb = await find(name);
  if (!sb) throw new Error(`no branch "${name}"`);
  if (sb.status === "paused") await sb.resume();
  else if (sb.status === "stopped") {
    await sb.start();
    await sh(sb, START);
  }
  return sb;
}

const steps = async (sb: Sandbox) => Number(await sh(sb, "ls log | wc -l"));

/**
 * Fork src. A running source is paused for the snapshot and resumed afterwards, so wait for it to be back.
 * With wait: false the child is returned while it is still booting.
 */
async function fork(src: Sandbox, name: string, opts: { wait?: boolean; from?: string } = {}) {
  return traced(`archil fork ${src.name} -> ${PREFIX}${name}`, async () => {
    const wasRunning = src.status === "running";
    // The "from" label records a branch's parent on the sandbox itself ("@" is not a legal label character, so it is stored as "."). A snapshot passes none and keeps its branch's.
    const child = await src.fork({ name: PREFIX + name, wait: opts.wait ?? true, ...(opts.from && { labels: { from: opts.from.replace("@", ".") } }) });
    if (wasRunning) {
      await src.refresh();
      await awaitRunning(src);
    }
    return child;
  });
}

/** Snapshot the database unless one already exists for its current step. */
async function snapshot(sb: Sandbox, name: string) {
  const [n, snap] = (await sh(sb, "echo $(ls log | wc -l) $(cat snap 2>/dev/null)")).split(" ");
  if (snap === n) return;
  // Written before the fork so the snapshot, and anything forked from it, knows it is already snapshotted.
  await sh(sb, `echo ${n} > snap`);
  let child: Sandbox;
  try {
    child = await fork(sb, `${name}--${n}`, { wait: false });
  } catch (e) {
    await sh(sb, snap ? `echo ${snap} > snap` : "rm -f snap").catch(() => {});
    throw e;
  }
  // The data is captured once fork() returns. Booting and pausing the child only stops it billing.
  parking = traced(`archil pause ${child.name}`, () => awaitRunning(child).then(() => child.pause()))
    .then(
      () => {},
      (e) => console.error(`ctrlz: warning: snapshot ${name}@${n} exists but could not be paused: ${e instanceof Error ? e.message : e}`),
    );
}

/**
 * Run a statement on a writable database and record it as a step if it changed anything.
 * Every step is snapshotted as soon as it exists, so any state can be branched from later.
 */
async function tracked(name: string, query: string) {
  const sb = await up(name);
  await snapshot(sb, name); // normally a no-op; covers a snapshot that failed earlier
  const out = await sh(sb, TRACKED, { SQL: query });
  const trailer = out.match(/\n?#ctrlz (\d+)$/);
  const body = trailer ? out.slice(0, trailer.index).trimEnd() : out;
  const step = Number(trailer?.[1] ?? 0);
  if (step) await snapshot(sb, name);
  return { out: cap(body), step };
}

const cap = (s: string) => (s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) + `\n... truncated, ${s.length} bytes total` : s);

/** Create the main database. Runs seedFile (a .sql file) if given; the seeded state is step 0. */
export const init = locked<[seedFile?: string], void>(async (seedFile) => {
  if (await find("main")) throw new Error("main already exists");
  const seed = seedFile && (await readFile(seedFile, "utf8"));
  const sb = await traced(`archil create sandbox ${PREFIX}main`, () =>
    archil.createSandbox({ name: PREFIX + "main", baseImage: "postgres:17", vcpuCount: 2, memSizeMiB: 4096 }),
  );
  // ponytail: local trust auth. Safe while no port is exposed; add passwords before exposing 5432.
  // ctrlz_ro can read everything and write nothing; it is how main is queried outside promote().
  await sh(
    sb,
    `mkdir -p ${DIR}/log $PGDATA && chown postgres:postgres $PGDATA && chmod 700 $PGDATA
     && gosu postgres initdb -D $PGDATA --auth-local=trust >/dev/null
     && echo "track_commit_timestamp = on" >> $PGDATA/postgresql.conf
     && ${START} && createdb -U postgres app
     && psql -X -U postgres -q -c "create role ctrlz_ro login in role pg_read_all_data"`.replace(/\n\s*/g, " "),
  );
  if (seed) await sh(sb, `${PSQL} -q -c "$SQL"`, { SQL: seed });
  await snapshot(sb, "main");
}, (seedFile) => `init main${seedFile ? ` with ${seedFile}` : ""}`);

/**
 * Create a branch. `from` is "main", another branch, or "<name>@<step>" for the state
 * that database was in after that step. Returns how long the fork took in ms.
 */
export const branch = locked(async (name: string, from: string = "main"): Promise<number> => {
  checkName(name);
  if (await find(name)) throw new Error(`branch "${name}" already exists`);
  const [parent = "", at] = from.split("@");
  const live = await up(parent);
  const now = await steps(live);
  const step = at === undefined ? now : Number(at);
  if (!Number.isInteger(step) || step < 0 || step > now)
    throw new Error(`"${parent}" has steps 0 to ${now}; cannot branch from "${from}"`);
  // Every step before the current one was snapshotted just before the statement that followed it.
  const src = step === now ? live : await find(`${parent}--${step}`);
  if (!src) throw new Error(`no snapshot of "${parent}" at step ${step}`);

  const t = performance.now();
  const child = await fork(src, name, { from });
  await sh(child, `pg_isready -q -t 5 || ${START}`);
  // A branch off main starts its own history. A branch off a branch keeps its parent's, so promote replays both.
  // Either way it has no snapshot of its own yet, whatever the snap file it inherited says.
  await sh(child, parent === "main" ? `rm -rf log snap dirty && mkdir log && echo ${step} > base` : "rm -f snap");
  const took = ms(t);
  await snapshot(child, name);
  return took;
}, (name, from = "main") => `branch ${name} from ${from}`);

/**
 * Run SQL and return psql's output (capped at 4 KB).
 * main is read-only here: it only changes through promote(). Branches are writable,
 * and a statement that changes one is recorded as its next step.
 */
export const sql = locked(async (name: string, query: string): Promise<string> => {
  if (name === "main")
    return cap(await sh(await up("main"), `psql -X -U ctrlz_ro -d app -v ON_ERROR_STOP=1 -c "$SQL" 2>&1`, { SQL: query }));
  const { out, step } = await tracked(name, query);
  return step ? `${out}\n-- recorded as step ${step} of ${name}` : out;
}, (name, query) => `sql ${name}: ${oneLine(query)}`, (out) => out.match(/-- recorded as (step \d+)/)?.[1]);

/** The recorded steps of a database: the first 200 bytes of each statement, in order. */
export const log = locked(async (name: string): Promise<string[]> => {
  const out = await sh(await up(name), `for f in log/*.sql; do [ -e "$f" ] && { head -c 200 "$f" | tr '\\n' ' '; echo; }; done; true`);
  return out ? out.split("\n").map((l) => l.replace(/\s+/g, " ").trim()) : [];
});

/**
 * Apply a branch to main: replay its recorded steps on main in one transaction.
 * Refuses if main has changed since the branch left it, or if the branch's log does not describe its data.
 */
export const promote = locked(async (name: string): Promise<number> => {
  if (name === "main") throw new Error("main cannot be promoted");
  const b = await up(name);
  const [base, dirty] = (await sh(b, "echo $(cat base) $(ls dirty 2>/dev/null)")).split(" ");
  if (dirty)
    throw new Error(`"${name}" cannot be promoted: a failed statement committed part of its work. Create a new branch from an earlier step of it.`);
  const count = await steps(b);
  if (!count) throw new Error(`nothing to promote: no statement has changed "${name}"`);
  const mainStep = await steps(await up("main"));
  if (Number(base) !== mainStep)
    throw new Error(`main has changed since "${name}" was created (main is at step ${mainStep}, the branch started from step ${base}). Create a new branch and redo the work.`);
  // Each statement on its own line and terminated, so a trailing "--" comment cannot swallow the next one.
  const bundle = await sh(b, `for f in log/*.sql; do cat "$f"; printf '\\n;\\n'; done`);
  await tracked("main", bundle);
  return count;
}, (name) => `promote ${name} to main`, (count) => `${count} steps`);

export const list = locked(async () => {
  const all = await archil.listSandboxes({ namePrefix: PREFIX });
  return all
    .sort((a, b) => +a.createdAt - +b.createdAt)
    .map((sb) => {
      const [name = "", step] = sb.name.slice(PREFIX.length).split("--");
      return step === undefined
        ? { name, kind: "branch", status: sb.status as string, from: (sb.labels?.from ?? "").replace(".", "@") }
        : { name: `${name}@${step}`, kind: "snapshot", status: sb.status as string, from: "" };
    });
});

async function remove(sbs: Sandbox[]) {
  // Newest first: a sandbox that still has forks cannot be deleted.
  for (const sb of sbs.sort((a, b) => +b.createdAt - +a.createdAt)) {
    await traced(`archil delete ${sb.name}`, async () => {
      if (sb.status !== "stopped") await sb.stop();
      await sb.delete();
    });
  }
  return sbs.length;
}

/** Delete a branch and its snapshots. main is only removed by destroy(). */
export const rm = locked(async (name: string) => {
  checkName(name);
  if (name === "main") throw new Error("refusing to delete main; use destroy");
  const all = await archil.listSandboxes({ namePrefix: PREFIX });
  const mine = all.filter((sb) => sb.name === PREFIX + name || sb.name.startsWith(`${PREFIX}${name}--`));
  if (!mine.length) throw new Error(`no branch "${name}"`);
  // Check before deleting anything: Archil will not delete a sandbox that still has forks,
  // and failing halfway would leave the branch without some of its snapshots.
  const children = all
    .filter((sb) => !sb.name.includes("--") && sb.labels?.from?.split(".")[0] === name)
    .map((sb) => sb.name.slice(PREFIX.length));
  if (children.length) throw new Error(`"${name}" still has branches forked from it: ${children.join(", ")}. Delete those first.`);
  await remove(mine);
}, (name) => `rm ${name}`);

/** Delete every ctrlz sandbox. */
export const destroy = locked(
  async () => remove(await archil.listSandboxes({ namePrefix: PREFIX })),
  () => "destroy",
  (count) => `${count} sandboxes`,
);
