# ctrlz

**Ctrl+Z for Postgres, built for agents.** Made on [Archil](https://archil.com) for the Archil Holiday Hackathon.

An agent that changes a production database gets one try. ctrlz gives it as many as it needs:

- **Branch:** fork the live database in a few seconds and work on the copy.
- **Rewind:** every change to a branch is snapshotted, so the agent can go back to any earlier step.
- **Promote:** only steps that already ran on a branch can reach `main`, in one transaction.

```
$ ./ctrlz agent "$(cat demo-task.txt)"

  ✓ run_sql main: select table_name, column_name, data_type, is_nullable from information_schema.columns ... (501 ms)
  ✓ run_sql main: select count(*), count(email), count(distinct email), count(distinct lower(email)), ... (3339 ms)
  ✓ create_branch email-fix (4799 ms)
  ✓ run_sql email-fix: create temp table m as select id, first_value(id) over (partition by lower(email) ... (3668 ms)  [step 1]
  ✓ run_sql email-fix: alter table users alter column email set not null; create unique index ... (4997 ms)  [step 2]
  ✓ run_sql main: select count(*), sum(total_cents) from orders; (1137 ms)
  ✓ run_sql email-fix: select count(*), sum(total_cents) from orders; (4093 ms)
  ✓ promote email-fix (6331 ms)
  ✓ run_sql main: select count(*), count(distinct lower(email)), count(*) filter (where email is null) ... (571 ms)

done in 47 s, 10 turns
```

That run cleaned up a table of one million users: it merged 2,000 duplicate accounts, moved their orders, filled 500 missing emails and added a case-insensitive unique index. `main` was never touched until the last step, and the state of `main` from before it is still one command away.

## Time travel

Every statement that changes a branch becomes a numbered step. Any earlier step can be branched from:

```
$ ./ctrlz branch demo
$ ./ctrlz sql demo "update users set full_name = 'x' where id = 1"
UPDATE 1
-- recorded as step 1 of demo
$ ./ctrlz sql demo "delete from orders where user_id = 5"      # oops
DELETE 1
-- recorded as step 2 of demo
$ ./ctrlz log demo
  1  update users set full_name = 'x' where id = 1
  2  delete from orders where user_id = 5
$ ./ctrlz branch undo --from demo@1                            # demo as it was after step 1
branch undo ready in 2109 ms
$ ./ctrlz sql undo "select count(*) from orders"               # the order is back
 202500
```

The same works on `main`: it is snapshotted before every promote, so `./ctrlz branch before --from main@0` gives you the database as it was before the first one.

## How it uses Archil

- **Postgres runs in an Archil sandbox**, with its data directory on the sandbox's root disk. That root disk is an Archil disk.
- **A branch is a sandbox fork.** `sandbox.fork()` checkpoints the root disk and creates a writable branch of it, and it carries the machine's memory along. The fork is a running Postgres with the same data, not a restore that has to start up and replay its log.
- **A snapshot is a paused fork.** Before a branch changes, ctrlz forks it and pauses the fork. A paused sandbox keeps its disk and memory and is not billed for compute. Rewinding is a fork of that paused snapshot.
- **The history travels with the data.** Each database keeps its own step log on its own disk, so a fork or snapshot always carries exactly the steps its data contains. There is no separate metadata store to fall out of sync.

Measured on the 1M-row demo database, on a 2 vCPU, 4 GiB sandbox:

| Operation | Time |
|---|---|
| Branch from `main` | 5 to 7 s for the first fork of a sandbox, about 3 s after |
| Branch from a snapshot | 1.5 to 2 s |
| Snapshot before a change | 3 to 4 s added to the statement |
| 25 snapshots on one branch | all kept, no limit hit |

Archil's docs say checkpoint and branch times are independent of disk size. I have not tested databases larger than this one.

## How the agent is kept safe

The agent is Claude, run through the Claude Agent SDK with no built-in tools. It has exactly four:

| Tool | What it does |
|---|---|
| `create_branch(name, from?)` | Fork `main`, a branch, or `<branch>@<step>` into a new writable branch. |
| `run_sql(branch, sql)` | Run SQL on a branch, or read-only on `main`. |
| `discard_branch(name)` | Delete a branch and its snapshots. |
| `promote(branch)` | Replay the branch's steps on `main` in one transaction. |

- **`main` is read-only to the agent.** Its queries on `main` run as a Postgres role that can read every table and write none. The database enforces this, not the prompt.
- **`promote` is the only write path to `main`**, and it takes a branch name, not SQL. The agent cannot run a statement on `main` that it has not already run on a branch.
- **A promotion is atomic.** If any replayed statement fails, `main` is unchanged.
- **A stale branch cannot be promoted.** If `main` has changed since the branch left it, promote refuses.
- **A half-changed branch cannot be promoted.** If a statement fails after committing part of its work, the branch's step log no longer describes its data. ctrlz detects this and refuses to promote it; the fix is to branch from an earlier step.
- **Steps are detected by Postgres, not by parsing SQL.** ctrlz compares the last committed transaction id and the state of all sequences before and after each statement. A `select` is not a step; a `select setval(...)` is.

## Run it

You need Node 24 or later, an Archil account on the Developer plan or above, and either a Claude Code login or an Anthropic API key.

```bash
bun install            # or: npm install
cp .env.example .env   # then fill in ARCHIL_API_KEY and ARCHIL_REGION
./ctrlz init seed.sql  # creates main with the demo data, about 10 seconds
./ctrlz agent "$(cat demo-task.txt)"
./ctrlz destroy        # deletes every ctrlz sandbox, which stops billing
```

The agent uses your Claude Code login by default. To use an API key, set `ANTHROPIC_API_KEY` in `.env`.

### Commands

```
ctrlz init [seed.sql]            create the main database
ctrlz branch <name> [--from x]   fork a branch from main, a branch, or <branch>@<step>
ctrlz sql <branch> "<query>"     run SQL (main is read-only)
ctrlz log <branch>               show the recorded steps of a branch
ctrlz promote <branch>           replay a branch's steps on main, in one transaction
ctrlz ls                         list branches and snapshots
ctrlz rm <name>                  delete a branch
ctrlz agent "<task>"             let the agent do a task, rehearsed on branches
ctrlz destroy                    delete everything, including main
```

### Test

```bash
npm test
```

This runs against real sandboxes for about 90 seconds and creates its own `main`, so it refuses to start while one exists. It checks:

- branches are isolated from `main` and from each other
- writes are recorded as steps and reads are not, including sequence changes
- a branch can be created from any earlier step, and reads on it are not recorded
- promote applies a rewound branch, and refuses a stale, empty or half-changed one
- `main` rejects direct writes, and can be branched from before a promote

## Layout

```
src/ctrlz.ts    branches, snapshots, steps, promote
src/agent.ts    the four tools and the agent loop
src/cli.ts      the command line
seed.sql        demo data
demo-task.txt   the demo task
test.ts         end-to-end check
```

## Limits

- **No merge.** Archil has no merge for disk branches, so promote replays SQL. A branch whose `main` has moved on has to be redone.
- **Rewinding `main` gives you a branch, not a new `main`.** `--from main@<step>` recovers the old data; swapping it in as `main` is not built.
- **One writer at a time.** Operations are serialized within one process. Two processes writing to the same branch at once are not coordinated.
- **Statements that cannot run in a transaction**, such as `create index concurrently`, cannot be promoted.
- **Temporary tables last for one statement call on a branch**, but promote replays all steps in one session. A branch that creates the same temporary table in two steps will fail to promote, leaving `main` unchanged.
- **Background writes can add a step.** If autovacuum commits during a read, the read is recorded as a step. Replaying it is harmless.
- **Forking pauses the source** for about a second while its state is captured.
- **Snapshots and branches cannot be deleted while something forked from them exists.** `ctrlz destroy` deletes in the right order.
- **Data lives on the sandbox root disk**, so deleting the `main` sandbox deletes the database.
- **Local connections are trusted without a password.** That is safe only because no port is exposed.
- **Every running branch is a running sandbox** and is billed as one. Paused snapshots are billed for storage only.

## License

[MIT](LICENSE)
