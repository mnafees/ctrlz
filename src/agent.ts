// The built-in agent: Claude with the ctrlz tools and nothing else. It can read main,
// but the only way it can change main is by promoting steps that already ran on a branch.
import { createSdkMcpServer, query } from "@anthropic-ai/claude-agent-sdk";
import * as ctrlz from "./ctrlz.ts";
import { INSTRUCTIONS, tools } from "./tools.ts";

// An empty ANTHROPIC_API_KEY= line in .env must not shadow the Claude Code login.
if (!process.env.ANTHROPIC_API_KEY) delete process.env.ANTHROPIC_API_KEY;

const SYSTEM = `You are a careful Postgres operator.

${INSTRUCTIONS}

Look at the data on main before deciding what to do. Make changes in small steps and verify each before the next.
Finish with a short report: what you changed, what you verified, and the numbers that prove it.`;

export async function run(task: string) {
  const { made, tools: defs } = tools(console.log);
  try {
    for await (const m of query({
      prompt: task,
      options: {
        model: "claude-sonnet-5-5",
        systemPrompt: SYSTEM,
        tools: [], // no built-in tools: the agent can only touch the database through ctrlz
        mcpServers: { ctrlz: createSdkMcpServer({ name: "ctrlz", tools: defs }) },
        allowedTools: defs.map((t) => `mcp__ctrlz__${t.name}`),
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
