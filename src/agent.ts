// The ctrlz agent: Claude with four tools and nothing else. It can read main,
// but the only way it can change main is by promoting steps that already ran on a branch.
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import * as ctrlz from "./ctrlz.ts";

// An empty ANTHROPIC_API_KEY= line in .env must not shadow the Claude Code login.
if (!process.env.ANTHROPIC_API_KEY) delete process.env.ANTHROPIC_API_KEY;

const SYSTEM = `You are a careful Postgres operator working through ctrlz, which gives you instant copies ("branches") of the production database "main".

How ctrlz works:
- main is read-only for you. Inspect it freely with run_sql, but every change must be rehearsed on a branch.
- Every statement that changes a branch is recorded as a numbered step, and run_sql tells you the step number. Queries that change nothing are not recorded.
- ctrlz snapshots a branch before each change. So when a step turns out wrong, do not start over: create a new branch from "<branch>@<step>", the last step that was still good, and continue from there.
- promote replays the branch's recorded steps on main in one transaction. It refuses a branch on which a failed statement committed part of its work; branch from an earlier step instead.

How to work:
- Look at the data on main before deciding what to do.
- Make changes on a branch in small steps, and verify each with queries (row counts, constraint checks, spot checks) before the next.
- Promote only a branch whose every step you want on main. After promoting, verify main with read-only queries.
- Finish with a short report: what you changed, what you verified, and the numbers that prove it.`;

const ms = (t: number) => Math.round(performance.now() - t);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 110);

export async function run(task: string) {
  // Branches made in this session, in creation order, so they can be cleaned up.
  const made: string[] = [];

  // Wrap a tool body: print one timed line per call, and turn a thrown error into a tool error.
  const timed = async (label: string, fn: () => Promise<string>) => {
    const t = performance.now();
    try {
      const text = await fn();
      const step = text.match(/-- recorded as (step \d+)/)?.[1];
      console.log(`  ✓ ${label} (${ms(t)} ms)${step ? `  [${step}]` : ""}`);
      return { content: [{ type: "text" as const, text }] };
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      console.log(`  ✗ ${label} (${ms(t)} ms)\n      ${oneLine(text)}`);
      return { content: [{ type: "text" as const, text }], isError: true };
    }
  };

  const server = createSdkMcpServer({
    name: "ctrlz",
    tools: [
      tool(
        "create_branch",
        "Create a new writable branch: a live copy of main as it is right now, or of another branch at an earlier step. Takes a few seconds regardless of data size.",
        {
          name: z.string().describe("lowercase letters and digits, separated by single dashes"),
          from: z
            .string()
            .optional()
            .describe('"main" (default), a branch name, or "<branch>@<step>" for that branch as it was after that step'),
        },
        ({ name, from }) =>
          timed(`create_branch ${name}${from ? ` from ${from}` : ""}`, async () => {
            const took = await ctrlz.branch(name, from);
            made.push(name);
            return `branch "${name}" ready in ${took} ms`;
          }),
      ),
      tool(
        "run_sql",
        'Run SQL on a branch, or on "main" (read-only). Returns psql output, capped at 4 KB. Several statements in one call run in one transaction and count as one step.',
        { branch: z.string(), sql: z.string() },
        ({ branch, sql }) =>
          timed(`run_sql ${branch}: ${oneLine(sql)}`, async () => (await ctrlz.sql(branch, sql)) || "(no output)"),
      ),
      tool("discard_branch", "Delete a branch and its snapshots.", { name: z.string() }, ({ name }) =>
        timed(`discard_branch ${name}`, async () => {
          await ctrlz.rm(name);
          return `discarded "${name}"`;
        }),
      ),
      tool(
        "promote",
        "Apply a branch to main: replays the branch's recorded steps, in order, in one transaction. main is snapshotted first.",
        { branch: z.string() },
        ({ branch }) => timed(`promote ${branch}`, async () => `promoted ${await ctrlz.promote(branch)} steps to main`),
      ),
    ],
  });

  try {
    for await (const m of query({
      prompt: task,
      options: {
        model: "claude-sonnet-5-5",
        systemPrompt: SYSTEM,
        tools: [], // no built-in tools: the agent can only touch the database through ctrlz
        mcpServers: { ctrlz: server },
        allowedTools: ["create_branch", "run_sql", "discard_branch", "promote"].map((n) => `mcp__ctrlz__${n}`),
        strictMcpConfig: true,
        settingSources: [],
        maxTurns: 40,
      },
    })) {
      if (m.type === "assistant") {
        for (const block of m.message.content)
          if (block.type === "text" && block.text.trim()) console.log(`\n${block.text.trim()}\n`);
      } else if (m.type === "result") {
        if (m.subtype !== "success") throw new Error(`agent stopped: ${m.subtype}`);
        console.log(`done in ${Math.round(m.duration_ms / 1000)} s, ${m.num_turns} turns`);
      }
    }
  } finally {
    // Branches cost compute while they run; never leave one behind. Newest first, since a
    // branch made from another branch's snapshot has to go before that snapshot can.
    for (const name of made.reverse()) await ctrlz.rm(name).catch(() => {});
  }
}
