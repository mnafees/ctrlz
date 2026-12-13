# ctrlz

Ctrl+Z for Postgres. Branch a live database, rewind to any earlier step, promote what works.

Runs on [Archil](https://archil.com) sandboxes. Includes an agent that can only change `main` through a branch.

## Install

Requires Node 24+ and an Archil API key (Developer plan or above).

```bash
git clone https://github.com/mnafees/ctrlz && cd ctrlz
npm install
cp .env.example .env   # set ARCHIL_API_KEY and ARCHIL_REGION
```

## Usage

```
$ ./ctrlz init seed.sql
main is up

$ ./ctrlz branch demo
branch demo ready in 6466 ms

$ ./ctrlz sql demo "update users set full_name = 'x' where id = 1"
UPDATE 1
-- recorded as step 1 of demo

$ ./ctrlz sql demo "delete from orders where user_id = 5"
DELETE 1
-- recorded as step 2 of demo

$ ./ctrlz log demo
  1  update users set full_name = 'x' where id = 1
  2  delete from orders where user_id = 5

$ ./ctrlz branch undo --from demo@1
branch undo ready in 2109 ms

$ ./ctrlz promote undo
promoted 1 steps to main
```

`main` is read-only. It changes only through `promote`, which replays a branch's steps in one transaction and snapshots `main` first. `--from main@0` is `main` before the first promote.

## Agent

```
$ ./ctrlz agent "$(cat demo-task.txt)"
  ✓ run_sql main: select table_name, column_name, data_type, is_nullable from ... (501 ms)
  ✓ create_branch email-fix (4799 ms)
  ✓ run_sql email-fix: create temp table m as select id, first_value(id) over ... (3668 ms)  [step 1]
  ✓ run_sql email-fix: alter table users alter column email set not null; create ... (4997 ms)  [step 2]
  ✓ run_sql email-fix: select count(*), sum(total_cents) from orders; (4093 ms)
  ✓ promote email-fix (6331 ms)
  ✓ run_sql main: select count(*), count(distinct lower(email)), ... (571 ms)
done in 47 s, 10 turns
```

Claude with four tools: `create_branch`, `run_sql`, `discard_branch`, `promote`. No shell, no file access. Uses your Claude Code login, or `ANTHROPIC_API_KEY` if set.

## Commands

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

Running branches are billed as sandboxes. `ctrlz destroy` when done.

## How it works

Postgres 17 runs in an Archil sandbox with its data on the sandbox's root disk.

| | |
|---|---|
| branch | `sandbox.fork()`: Archil checkpoints and branches the disk, memory included, so the fork is a running Postgres |
| snapshot | a paused fork, taken before each change to a branch |
| step | a statement that changed data, stored on the database's own disk so forks carry their history |
| promote | replays the branch's steps on `main` in one transaction |

A statement counts as a step if the last committed transaction id or any sequence moved while it ran. Reads are not steps.

`promote` refuses a branch if `main` changed since it was forked, or if a failed statement committed part of its work.

Timings on a 1M-row database, 2 vCPU / 4 GiB:

| | |
|---|---|
| branch from `main` | 3 to 7 s |
| branch from a snapshot | 1.5 to 2 s |
| snapshot overhead per change | 3 to 4 s |

## Limits

- No merge. If `main` moved, redo the branch.
- `--from main@N` gives a branch, not a new `main`.
- One writer per branch.
- `create index concurrently` and other non-transactional statements cannot be promoted.
- Data lives on the sandbox root disk. Deleting `main` deletes the database.
- Local trust auth, no exposed port.

## Test

```bash
npm test   # ~90 s against real sandboxes; refuses to run if main exists
```

## License

[MIT](LICENSE)
