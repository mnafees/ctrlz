# ctrlz

Undo for Postgres.

ctrlz runs Postgres inside an [Archil](https://archil.com) sandbox and uses Archil's sandbox forking to copy the whole running database in a few seconds. You work on the copy, or you let an AI agent work on it. Every change to a copy is recorded, so you can go back to how it looked before any of them. When you like the result, ctrlz replays those changes on the real database in one transaction.

I built it for the Archil Holiday Hackathon. I wanted to let Claude run migrations on a database without giving it any way to wreck that database.

```mermaid
flowchart LR
  M0[("main@0")] -->|"branch tidy"| T0("tidy@0")
  T0 -->|"step 1: create index"| T1("tidy@1")
  T1 -->|"step 2: delete orders"| T2("tidy@2")
  T1 -->|"branch retry --from tidy@1"| R1("retry@1")
  R1 -->|"promote retry"| M1[("main@1")]
  M0 -.->|"replays step 1 in one transaction"| M1
```

In that picture the delete in step 2 was a mistake. `retry` starts from the branch as it was after step 1, and only step 1 ends up on `main`.

## Setup

You need Node 24 or newer and an Archil API key on the Developer plan or above.

```bash
git clone https://github.com/mnafees/ctrlz && cd ctrlz
npm install
cp .env.example .env   # put your ARCHIL_API_KEY and ARCHIL_REGION in here
./ctrlz init seed.sql  # starts main with a demo database of 1M users
```

Every running branch is a running sandbox and costs money. Run `./ctrlz destroy` when you're done.

## Let Claude use it

```
$ ./ctrlz claude
```

This opens your usual Claude Code, on your usual login, but with its built-in tools switched off. It can't run shell commands, read or edit files, or browse. All it has is five ctrlz tools: `create_branch`, `run_sql`, `list_branches`, `discard_branch` and `promote`.

Then ask it for something:

```
> On a branch, add an index on orders(total_cents), then delete orders under 1010 cents.
  Then go back to just after the index and promote that.
```

Claude can read `main` but can't write to it. The only way a change reaches `main` is `promote`, and `promote` takes a branch name, not SQL. So anything that lands on `main` has already run on a branch.

Branch work runs without asking you. `promote` doesn't: Claude Code stops and asks for your approval first, so nothing reaches `main` unless you say yes.

`./ctrlz agent "<task>"` does the same thing without the chat: it runs one task and exits. Other MCP clients can connect to `./ctrlz mcp`, and there's a `.mcp.json` in the repo for that, but those clients keep their own tools.

## Watch it happen

Open a second terminal:

```
$ ./ctrlz watch

 ctrlz  aws-eu-west-1   3 running · 3 paused   q to quit

 ARCHIL SANDBOXES
 ● main                           running                          snapshots @0
 └─ ● tidy                        running   from main              snapshots @0 @1
    └─ ● retry                    running   from tidy@1

 ACTIVITY
 23:52:34 ✓ branch tidy from main                                                         4609 ms
 23:52:34 ✓    archil fork ctrlz-main -> ctrlz-tidy                                       3482 ms
 23:52:43 ✓ sql tidy: delete from orders where total_cents < 1010                 step 1  3197 ms
 23:52:44 ✓    archil fork ctrlz-tidy -> ctrlz-tidy--0                                    2269 ms
 23:52:46 ✓    archil pause ctrlz-tidy--0                                                 1303 ms
 23:53:00 ✓ branch retry from tidy@1                                                      2556 ms
 23:53:01 ✓    archil fork ctrlz-tidy--1 -> ctrlz-retry                                   1250 ms
 23:53:08 ✓ sql retry: create index on orders(total_cents)                         step 2  648 ms
```

The top half is the list of sandboxes on Archil, arranged by which one was forked from which. The bottom half is what ctrlz is doing right now, with the Archil calls behind each operation indented under it.

## Use it by hand

You don't need Claude for any of this.

```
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

`main` gets a snapshot before every promote, so `--from main@0` gives you `main` as it was before the first one.

All the commands:

```
ctrlz init [seed.sql]            create the main database
ctrlz branch <name> [--from x]   fork a branch from main, a branch, or <branch>@<step>
ctrlz sql <branch> "<query>"     run SQL (main is read-only)
ctrlz log <branch>               show the recorded steps of a branch
ctrlz promote <branch>           replay a branch's steps on main, in one transaction
ctrlz ls                         list branches and snapshots
ctrlz rm <name>                  delete a branch
ctrlz agent "<task>"             let the built-in agent do a task, rehearsed on branches
ctrlz claude [args]              Claude Code with the ctrlz tools and nothing else
ctrlz mcp                        serve the tools over MCP, for any MCP client
ctrlz watch                      live view of the sandboxes and what is being done to them
ctrlz destroy                    delete everything, including main
```

## How it works

Postgres 17 runs in an Archil sandbox, and its data directory sits on the sandbox's root disk, which is an Archil disk.

A branch is `sandbox.fork()`. Archil checkpoints the disk, makes a writable branch of it, and brings the machine's memory along. What comes back is a second Postgres that is already running with the same data. Nothing gets restored or replayed.

A snapshot is the same fork, paused straight away. A paused sandbox keeps its disk and memory but isn't billed for compute. ctrlz takes one when a branch is created and after every change to it, and rewinding is just forking that paused snapshot.

```mermaid
sequenceDiagram
  participant C as Claude
  participant Z as ctrlz
  participant A as Archil
  participant P as Postgres in the sandbox
  C->>Z: run_sql on branch tidy
  Z->>A: fork the tidy sandbox
  A-->>Z: snapshot tidy@1, paused in the background
  Z->>P: run the statement
  P-->>Z: DELETE 223
  Z->>P: did a transaction commit or a sequence move?
  Z-->>C: output, recorded as step 2
```

To decide whether a statement was a change, ctrlz doesn't parse the SQL. It asks Postgres for the last committed transaction id and the state of the sequences before and after. If either moved, the statement becomes a step. A plain `select` doesn't move them, so reads aren't steps.

Each database keeps its list of steps on its own disk. A fork or a snapshot therefore carries exactly the steps that its data contains, and I don't need a separate place to track that.

`promote` will refuse a branch in two cases. One is when `main` has changed since the branch was forked. The other is when a statement failed on the branch after committing part of its work, because then the list of steps no longer matches the data.

Rough timings on the demo database, on a 2 vCPU / 4 GiB sandbox:

| | |
|---|---|
| branch from `main` | 3 to 7 s |
| branch from a snapshot | 1.5 to 2.5 s |
| extra time per change, for the snapshot | about 3 s |

## What it doesn't do

- Only `ctrlz claude` asks before a promote. `ctrlz agent` runs unattended and promotes on its own, and other MCP clients follow their own permission settings.
- There's no merge. If `main` moved while you were on a branch, you redo the branch.
- Rewinding `main` gives you a branch with the old data. It doesn't replace `main`.
- Two processes writing to the same branch at once will step on each other.
- You can't delete a branch while another branch forked from it still exists.
- Statements that can't run inside a transaction, like `create index concurrently`, can't be promoted.
- The data lives on the sandbox's root disk. Delete the `main` sandbox and the database is gone.
- Postgres trusts local connections without a password. That's fine only because no port is exposed.
- I've only tried it on the 1M-row demo database.

## Tests

```bash
npm test
```

This takes about two minutes and runs against real sandboxes. It uses its own sandbox names, so it leaves your `main` alone.

## License

[MIT](LICENSE)
