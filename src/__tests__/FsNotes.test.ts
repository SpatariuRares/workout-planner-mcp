import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fsVault } from "../fs/FsVault";
import { connect, type Connection } from "./mcpClient";

const HEADER =
  "date,exercise,reps,weight,volume,origine,workout,timestamp,notes,protocol,weightUnit";

/** A vault on disk, outside the worktree, removed after each test */
function makeVault(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "workout-mcp-notes-"));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

/** Every file under a folder with its text and modification time */
function contents(root: string, dir = ""): Array<[string, string, number]> {
  return readdirSync(join(root, dir))
    .sort()
    .flatMap((name) => {
      const path = dir ? `${dir}/${name}` : name;
      const stat = statSync(join(root, path));
      return stat.isDirectory()
        ? contents(root, path)
        : [[path, readFileSync(join(root, path), "utf8"), stat.mtimeMs] as [string, string, number]];
    });
}

const PUSH = [
  "## Chest",
  "",
  "```workout-sets",
  "exercise: Bench Press",
  "sets: 4",
  "rest: 120",
  "```",
  "",
].join("\r\n");

describe("workout notes on disk", () => {
  let connection: Connection | undefined;
  let vaultPath: string | undefined;
  afterEach(async () => {
    await connection?.close();
    connection = undefined;
    if (vaultPath) rmSync(vaultPath, { recursive: true, force: true });
    vaultPath = undefined;
  });

  it("finds a CRLF workout note in a subfolder, never in hidden folders, and leaves the vault as it was", async () => {
    vaultPath = makeVault({
      ".obsidian/plugins/workout-planner/data.json": JSON.stringify({ csvLogFilePath: "workout_logs.csv" }),
      "workout_logs.csv": [HEADER, "2024-01-02T10:00:00.000Z,Bench Press,8,80,640,,Push,1704189600000,,,kg"].join("\n"),
      "Program/Block 1/Push.md": PUSH,
      ".trash/Leg Day.md": "## Old\n",
      "Program/Leg Day.txt": "not a note",
    });
    const before = contents(vaultPath);
    connection = await connect(fsVault(vaultPath));
    const { client } = connection;

    const plan = await client.callTool({ name: "session_plan", arguments: { workout: "push" } });
    const week = await client.callTool({
      name: "current_week",
      arguments: { workout: "Program/Block 1/Push.md", day: "2024-01-10" },
    });
    const missing = await client.callTool({ name: "session_plan", arguments: { workout: "Leg Day" } });

    expect(plan.structuredContent).toEqual({
      workout: "Push",
      path: "Program/Block 1/Push.md",
      steps: [
        {
          exercise: "Bench Press",
          sets: 4,
          rest: { type: "countdown", duration: 120 },
          restSeconds: 120,
        },
      ],
    });
    expect(week.structuredContent).toMatchObject({ workout: "Push", week: 2 });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toContain("Leg Day");
    expect(contents(vaultPath)).toEqual(before);
  });
});
