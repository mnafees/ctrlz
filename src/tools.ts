// The ctrlz tools, shared by the built-in agent (`ctrlz agent`) and the MCP server (`ctrlz mcp`).
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import * as ctrlz from "./ctrlz.ts";

/** How ctrlz works, for whichever model is holding the tools. */
export const INSTRUCTIONS = `ctrlz gives you instant copies ("branches") of the Postgres database "main".

- main is read-only. Inspect it freely with run_sql, but every change must be made on a branch first.
- Every statement that changes a branch is recorded as a numbered step, and run_sql tells you the step number. Queries that change nothing are not recorded.
- A branch is snapshotted before each change. When a step turns out wrong, do not start over: create a new branch from "<branch>@<step>", the last step that was still good, and continue from there.
- promote replays a branch's recorded steps on main in one transaction. It refuses a branch whose main has since changed, and a branch on which a failed statement committed part of its work; in that case branch from an earlier step.
- Verify a branch with queries (row counts, constraint checks, spot checks) before promoting it, and verify main afterwards.
- Every running branch costs money. Discard branches you no longer need.`;

const ms = (t: number) => Math.round(performance.now() - t);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 110);

/**
 * Build the tools. `print` receives one line per finished call.
 * `made` collects the branches created through these tools, in order, so a caller can clean up.
 */
export function tools(print: (line: string) => void = () => {}) {
  const made: string[] = [];

  const timed = async (label: string, fn: () => Promise<string>) => {
    const t = performance.now();
    try {
      const text = await fn();
      const step = text.match(/-- recorded as (step \d+)/)?.[1];
      print(`  ✓ ${label} (${ms(t)} ms)${step ? `  [${step}]` : ""}`);
      return { content: [{ type: "text" as const, text }] };
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      print(`  ✗ ${label} (${ms(t)} ms)\n      ${oneLine(text)}`);
      return { content: [{ type: "text" as const, text }], isError: true };
    }
  };

  return {
    made,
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
      tool("list_branches", "List main, every branch with the branch or step it was created from, and every snapshot.", {}, () =>
        timed("list_branches", async () =>
          (await ctrlz.list())
            .map((r) => `${r.name}  ${r.kind}  ${r.status}${r.from ? `  from ${r.from}` : ""}`)
            .join("\n"),
        ),
      ),
      tool("discard_branch", "Delete a branch and its snapshots.", { name: z.string() }, ({ name }) =>
        timed(`discard_branch ${name}`, async () => {
          await ctrlz.rm(name);
          return `discarded "${name}"`;
        }),
      ),
      tool(
        "promote",
        "Apply a branch to main: replays the branch's recorded steps, in order, in one transaction. This changes the real database. Before calling it, tell the user exactly what will change on main.",
        { branch: z.string() },
        ({ branch }) => timed(`promote ${branch}`, async () => `promoted ${await ctrlz.promote(branch)} steps to main`),
      ),
    ],
  };
}
