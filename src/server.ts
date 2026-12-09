// The Workout Planner MCP server: `node mcp-server.js <vault path>`.
// Started by an MCP client over stdio; stdout is the protocol channel, so
// anything else goes to stderr.
import { resolve } from "path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createWorkoutDataServer } from "./WorkoutDataServer";
import { fsVault } from "./fs/FsVault";
import { TaskStore } from "./tasks";

const USAGE = "Usage: node mcp-server.js <vault path> [--config-dir <folder>]";

function main(args: string[]): void {
  const configAt = args.indexOf("--config-dir");
  const configDir = configAt === -1 ? undefined : args[configAt + 1];
  const positional =
    configAt === -1 ? args : args.filter((_, i) => i !== configAt && i !== configAt + 1);
  if (positional.length !== 1 || (configAt !== -1 && !configDir)) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }

  const open = fsVault(resolve(positional[0]), { configDir });
  // One store for the process: the SDK may build more than one server from the factory
  const tasks = new TaskStore();
  const handle = serveStdio(() => createWorkoutDataServer(open, { tasks }), {
    onerror: (error) => process.stderr.write(`${error.message}\n`),
  });
  // A signal listener replaces Node's default exit: close, then exit even
  // if a call still holds the event loop (a read that hangs)
  const stop = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main(process.argv.slice(2));
