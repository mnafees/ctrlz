import * as ctrlz from "./ctrlz.ts";

const USAGE = `usage:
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
  ctrlz destroy                    delete everything, including main`;

const [cmd, ...args] = process.argv.slice(2);
const need = (v: string | undefined, what: string) => {
  if (!v) throw new Error(`missing ${what}\n${USAGE}`);
  return v;
};

try {
  switch (cmd) {
    case "init":
      ctrlz.resetFeed(); // a new main starts a new activity feed
      await ctrlz.init(args[0]);
      console.log("main is up");
      break;
    case "branch": {
      const from = args.indexOf("--from");
      const took = await ctrlz.branch(need(args[0], "branch name"), from > 0 ? need(args[from + 1], "--from value") : "main");
      console.log(`branch ${args[0]} ready in ${took} ms`);
      break;
    }
    case "sql":
      console.log(await ctrlz.sql(need(args[0], "branch"), need(args[1], "query")));
      break;
    case "log":
      (await ctrlz.log(need(args[0], "branch"))).forEach((line, i) => console.log(`${String(i + 1).padStart(3)}  ${line}`));
      break;
    case "promote":
      console.log(`promoted ${await ctrlz.promote(need(args[0], "branch"))} steps to main`);
      break;
    case "ls":
      console.table(await ctrlz.list());
      break;
    case "rm":
      await ctrlz.rm(need(args[0], "branch name"));
      console.log(`deleted ${args[0]}`);
      break;
    case "agent":
      await (await import("./agent.ts")).run(need(args[0], "task"));
      break;
    case "mcp": {
      // stdout carries the protocol from here on; nothing else may print to it.
      const { createSdkMcpServer } = await import("@anthropic-ai/claude-agent-sdk");
      const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
      const { INSTRUCTIONS, tools } = await import("./tools.ts");
      const server = createSdkMcpServer({ name: "ctrlz", instructions: INSTRUCTIONS, tools: tools().tools });
      const transport = new StdioServerTransport();
      await server.instance.connect(transport);
      await new Promise<void>((resolve) => {
        transport.onclose = resolve;
        process.stdin.on("end", resolve);
      });
      break;
    }
    case "watch":
      await (await import("./watch.ts")).watch();
      break;
    case "destroy":
      console.log(`deleted ${await ctrlz.destroy()} sandboxes`);
      break;
    default:
      console.log(USAGE);
      process.exitCode = cmd ? 1 : 0;
  }
} catch (e) {
  console.error(`ctrlz: ${e instanceof Error ? e.message : e}`);
  process.exitCode = 1;
}
await ctrlz.settle(); // let the last snapshot finish pausing before the process exits

