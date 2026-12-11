import { execFile, spawn } from "child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { promisify } from "util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";

const run = promisify(execFile);
const ROOT = resolve(__dirname, "../..");

/** Builds the server bundle through src/build.mjs, as `npm run build` does */
function build(outfile: string, options: Record<string, unknown> = {}) {
  const script = `
    import { buildMcpServer } from "./src/build.mjs";
    await buildMcpServer(${JSON.stringify({ outfile, ...options })});
  `;
  return run(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT });
}

describe("src/build.mjs run as a program", () => {
  /** Whether build.mjs sees itself as the program `node <argv1>` runs */
  async function isMain(file: string, argv1: string): Promise<boolean> {
    const script = `
      import { pathToFileURL } from "url";
      import { isMainModule } from "./src/build.mjs";
      process.stdout.write(String(isMainModule(pathToFileURL(${JSON.stringify(file)}).href, ${JSON.stringify(argv1)})));
    `;
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", script], {
      cwd: ROOT,
    });
    return stdout === "true";
  }

  it("builds when its path has spaces or non-ASCII letters", async () => {
    // Real path: Node gives import.meta.url with symlinks (macOS /var) resolved
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "workout mcp é-")));
    try {
      const file = join(dir, "build.mjs");
      writeFileSync(file, "");

      expect(await isMain(file, file)).toBe(true);
      expect(await isMain(file, join(dir, "other.mjs"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("MCP server bundle", () => {
  let scratch: string;
  let bundle: string;

  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), "workout-mcp-bundle-"));
    bundle = join(scratch, "mcp-server.js");
    await build(bundle, { meta: true });
  }, 60_000);

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("uses the obsidian stand-in, never the obsidian module", () => {
    const meta = JSON.parse(readFileSync(`${bundle}.meta.json`, "utf8")) as {
      inputs: Record<string, unknown>;
    };
    const inputs = Object.keys(meta.inputs);

    expect(inputs).toContain("src/obsidian-node.ts");
    expect(inputs.filter((path) => path.includes("node_modules/obsidian/"))).toEqual([]);
    expect(readFileSync(bundle, "utf8")).not.toMatch(/require\(["']obsidian["']\)/);
  });

  it("fails the build when the bundle would load the obsidian module", async () => {
    // As if the stand-in were dropped and obsidian left to be loaded at run time
    await expect(
      build(join(scratch, "bad.js"), { alias: {}, external: ["obsidian"] }),
    ).rejects.toThrow(/must not include or load the obsidian module/);
  }, 60_000);

  it("advertises tasks and answers last_sets over stdio for a vault on disk", async () => {
    const vault = join(scratch, "vault");
    mkdirSync(join(vault, "Exercises"), { recursive: true });
    mkdirSync(join(vault, ".obsidian/plugins/workout-planner"), { recursive: true });
    writeFileSync(
      join(vault, ".obsidian/plugins/workout-planner/data.json"),
      JSON.stringify({ csvLogFilePath: "log.csv", exerciseFolderPath: "Exercises" }),
    );
    writeFileSync(
      join(vault, "log.csv"),
      "date,exercise,reps,weight,volume,origine,workout,timestamp,notes,protocol\n" +
        "2024-01-15T10:00:00.000Z,Squat,5,100,500,,Legs,1705312800000,,\n",
    );
    writeFileSync(join(vault, "Exercises/Back Squat.md"), "---\naliases: [Squat]\n---\n");

    const client = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [bundle, vault] }),
    );
    try {
      expect((await client.discover()).capabilities.extensions).toHaveProperty([
        "io.modelcontextprotocol/tasks",
      ]);
      const result = await client.callTool({
        name: "last_sets",
        arguments: { exercise: "squat" },
      });
      expect(result.structuredContent).toMatchObject({
        exercise: "Back Squat",
        sets: [{ exercise: "Squat", reps: 5, weight: 100 }],
      });
    } finally {
      await client.close();
    }
  }, 30_000);

  it("previews and applies start_new_program over stdio, with the plan's messages in English", async () => {
    const vault = join(scratch, "program-vault");
    mkdirSync(join(vault, "Workouts"), { recursive: true });
    mkdirSync(join(vault, ".obsidian/plugins/workout-planner"), { recursive: true });
    writeFileSync(
      join(vault, ".obsidian/plugins/workout-planner/data.json"),
      JSON.stringify({ csvLogFilePath: "log.csv", currentProgramFolder: "Workouts" }),
    );
    const log =
      "date,exercise,reps,weight,volume,origine,workout,timestamp,notes,protocol\n" +
      "2024-01-15T10:00:00.000Z,Squat,5,100,500,,Legs,1705312800000,,\n";
    writeFileSync(join(vault, "log.csv"), log);
    writeFileSync(join(vault, "Workouts/Legs.md"), "```workout-sets\nexercise: Squat\n```\n");
    writeFileSync(join(vault, "Home.md"), "[[Legs]]\n");

    const client = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [bundle, vault] }),
    );
    const call = async (args: Record<string, unknown>) =>
      (await client.callTool({ name: "start_new_program", arguments: args })).structuredContent as {
        status: string;
        plan: { token: string; days: Array<{ problems: Array<{ errors: string[] }> }> };
      };
    try {
      const twoSessions = await call({
        archiveName: "Old",
        days: [{ name: "Push", blocks: [{ type: "workout-session" }, { type: "workout-session" }] }],
      });
      const [message] = twoSessions.plan.days[0].problems[1].errors;
      expect(message).toBeTruthy();
      expect(message).not.toMatch(/^programs\./);

      const days = [{ name: "Push", blocks: [{ type: "workout-session" }] }];
      const preview = await call({ archiveName: "Old", days });
      expect(preview.status).toBe("preview");
      const done = await call({ archiveName: "Old", days, token: preview.plan.token });

      expect(done.status).toBe("done");
      expect(readFileSync(join(vault, "Archive/Old/Legs.md"), "utf8")).toMatch(/^---\nid: /);
      expect(readFileSync(join(vault, "Workouts/Push.md"), "utf8")).toContain("workout-session");
      expect(readFileSync(join(vault, "Home.md"), "utf8")).toBe("[[Archive/Old/Legs|Legs]]\n");
      expect(readFileSync(join(vault, "log.csv"), "utf8")).toContain("workoutId");
    } finally {
      await client.close();
    }
  }, 30_000);

  it.each([
    ["after the vault", (vault: string) => [vault, "--config-dir", ".config"]],
    ["before the vault", (vault: string) => ["--config-dir", ".config", vault]],
  ])("reads the settings from --config-dir given %s", async (_where, argsOf) => {
    const vault = join(scratch, `config-dir-vault-${_where.replace(/ /g, "-")}`);
    mkdirSync(join(vault, ".config/plugins/workout-planner"), { recursive: true });
    mkdirSync(join(vault, "Data"), { recursive: true });
    writeFileSync(
      join(vault, ".config/plugins/workout-planner/data.json"),
      JSON.stringify({ csvLogFilePath: "Data/log.csv" }),
    );
    writeFileSync(
      join(vault, "Data/log.csv"),
      "date,exercise,reps,weight,volume,origine,workout,timestamp,notes,protocol\n" +
        "2024-01-15T10:00:00.000Z,Squat,5,100,500,,Legs,1705312800000,,\n",
    );
    const client = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [bundle, ...argsOf(vault)] }),
    );
    try {
      const result = await client.callTool({
        name: "last_sets",
        arguments: { exercise: "Squat" },
      });
      expect(result.structuredContent).toMatchObject({
        sets: [{ exercise: "Squat", reps: 5, weight: 100 }],
      });
    } finally {
      await client.close();
    }
  }, 30_000);

  it.each([[["--config-dir"]], [["vault", "--config-dir"]], [[]]])(
    "prints the usage and exits with 2 for the arguments %j",
    async (args) => {
      const failure = await run(process.execPath, [bundle, ...args]).catch(
        (error: { code: number; stderr: string }) => error,
      );

      expect(failure).toMatchObject({
        code: 2,
        stderr: expect.stringContaining("Usage: node mcp-server.js <vault path> [--config-dir <folder>]"),
      });
    },
    30_000,
  );

  it.each(["SIGTERM", "SIGINT"] as const)(
    "closes and exits on %s while its client keeps stdin open",
    async (signal) => {
      const vault = join(scratch, "signal-vault");
      mkdirSync(vault, { recursive: true });
      const child = spawn(process.execPath, [bundle, vault], { stdio: ["pipe", "pipe", "pipe"] });
      try {
        // Answering a request means its signal handlers are in place
        const answered = new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`,
        );
        await answered;
        const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));

        child.kill(signal);

        const outcome = await Promise.race([
          exited.then((code) => ({ exited: true, code })),
          new Promise<{ exited: false }>((resolve) =>
            setTimeout(() => resolve({ exited: false }), 3_000),
          ),
        ]);
        expect(outcome).toEqual({ exited: true, code: 0 });
      } finally {
        child.kill("SIGKILL");
      }
    },
    30_000,
  );

  it("serves the log-review skill from the bundle alone, outside the repository", async () => {
    // The bundle sits in a temp folder with no skill files next to it
    const vault = join(scratch, "empty-vault");
    mkdirSync(vault, { recursive: true });
    const client = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [bundle, vault], cwd: scratch }),
    );
    try {
      const skills = new SkillsClient(client);
      const { skills: listed } = await skills.list();
      const manifest = await skills.read(listed[0]);

      expect(listed.map((s) => s.frontmatter.name)).toEqual(["log-review"]);
      expect(manifest.verified).toBe(true);
      expect(manifest.text).toContain("name: log-review");
    } finally {
      await client.close();
    }
  }, 30_000);
});
