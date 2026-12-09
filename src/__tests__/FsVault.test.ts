import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  appendFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fsVault } from "../fs/FsVault";
import { connect, type Connection } from "./mcpClient";

const HEADER =
  "date,exercise,reps,weight,volume,origine,workout,timestamp,notes,protocol,weightUnit";

/** A vault on disk, outside the worktree, removed after each test */
function makeVault(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "workout-mcp-vault-"));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

const DATA_JSON = ".obsidian/plugins/workout-planner/data.json";
const SETTINGS = JSON.stringify({
  csvLogFilePath: "Log/workout_logs.csv",
  exerciseFolderPath: "Exercises",
  weightUnit: "kg",
});

describe("fsVault", () => {
  let connection: Connection | undefined;
  let vaultPath: string | undefined;
  afterEach(async () => {
    await connection?.close();
    connection = undefined;
    if (vaultPath) rmSync(vaultPath, { recursive: true, force: true });
    vaultPath = undefined;
  });

  async function call(path: string, args: Record<string, unknown>) {
    connection ??= await connect(fsVault(path));
    return connection.client.callTool({ name: "last_sets", arguments: args });
  }

  it("reads a CRLF log with quoted fields and pages with aliases as a list or a string", async () => {
    vaultPath = makeVault({
      [DATA_JSON]: SETTINGS,
      "Log/workout_logs.csv": [
        HEADER,
        '2024-01-15T10:00:00.000Z,Bench Press,8,80,640,,Push,1705312800000,"slow, ""paused""\r\nreps",,kg',
        "2024-01-15T10:10:00.000Z,Back squat,5,120,600,,Legs,1705313400000,,,kg",
      ].join("\r\n"),
      "Exercises/Bench Press.md": "---\naliases:\n  - BP\n  - Panca piana\n---\n# Bench\n",
      "Exercises/Legs/Squat.md": "---\r\naliases: Back squat\r\n---\r\n",
    });

    const bench = await call(vaultPath, { exercise: "panca piana" });
    const squat = await call(vaultPath, { exercise: "Squat" });

    expect(bench.structuredContent).toMatchObject({
      exercise: "Bench Press",
      sets: [{ reps: 8, weight: 80, notes: 'slow, "paused"\r\nreps', workout: "Push" }],
    });
    expect(squat.structuredContent).toMatchObject({
      exercise: "Squat",
      sets: [{ exercise: "Back squat", reps: 5, weight: 120 }],
    });
  });

  it("skips a broken symlink and a symlink loop in the exercise folder", async () => {
    vaultPath = makeVault({
      [DATA_JSON]: SETTINGS,
      "Log/workout_logs.csv": [
        HEADER,
        "2024-01-15T10:00:00.000Z,BP,8,80,640,,Push,1705312800000,,,kg",
      ].join("\n"),
      "Exercises/Bench Press.md": "---\naliases: BP\n---\n",
    });
    symlinkSync(join(vaultPath, "Exercises/nowhere.md"), join(vaultPath, "Exercises/Broken.md"));
    mkdirSync(join(vaultPath, "Exercises/Legs"));
    symlinkSync(join(vaultPath, "Exercises"), join(vaultPath, "Exercises/Legs/loop"));

    const result = await call(vaultPath, { exercise: "BP" });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      exercise: "Bench Press",
      sets: [{ exercise: "BP", reps: 8, weight: 80 }],
    });
  });

  it("reads the log again on every call", async () => {
    vaultPath = makeVault({
      [DATA_JSON]: SETTINGS,
      "Log/workout_logs.csv": `${HEADER}\n2024-01-15T10:00:00.000Z,Squat,5,100,500,,Legs,1705312800000,,,kg`,
    });
    await call(vaultPath, { exercise: "Squat" });

    appendFileSync(
      join(vaultPath, "Log/workout_logs.csv"),
      "\n2024-01-16T10:00:00.000Z,Squat,5,105,525,,Legs,1705399200000,,,kg",
    );
    const result = await call(vaultPath, { exercise: "Squat" });

    expect(result.structuredContent).toMatchObject({
      sets: [{ weight: 100 }, { weight: 105 }],
    });
  });

  it("uses the default settings when the plugin has saved none", async () => {
    vaultPath = makeVault({
      "theGYM/Log/workout_logs.csv": `${HEADER}\n2024-01-15T10:00:00.000Z,Squat,5,100,500,,Legs,1705312800000,,,kg`,
    });

    const result = await call(vaultPath, { exercise: "Squat" });

    expect(result.structuredContent).toMatchObject({ sets: [{ weight: 100 }] });
  });

  it("finds the settings of a plugin installed in a folder of another name", async () => {
    vaultPath = makeVault({
      ".obsidian/plugins/some-other/manifest.json": JSON.stringify({ id: "some-other" }),
      ".obsidian/plugins/obsidian-workout-plugin/manifest.json": JSON.stringify({
        id: "workout-planner",
      }),
      ".obsidian/plugins/obsidian-workout-plugin/data.json": SETTINGS,
      "Log/workout_logs.csv": `${HEADER}\n2024-01-15T10:00:00.000Z,Squat,5,100,500,,Legs,1705312800000,,,kg`,
    });

    const result = await call(vaultPath, { exercise: "Squat" });

    expect(result.structuredContent).toMatchObject({ sets: [{ weight: 100 }] });
  });

  it("gives no sets when the log file is missing", async () => {
    vaultPath = makeVault({ [DATA_JSON]: SETTINGS });

    const result = await call(vaultPath, { exercise: "Squat" });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ sets: [] });
  });

  it("names a vault path that is not a folder", async () => {
    const missing = join(tmpdir(), "workout-mcp-no-such-vault");

    const result = await call(missing, { exercise: "Squat" });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(`Vault folder not found: ${missing}`);
  });

  it("names a data.json it can't read", async () => {
    vaultPath = makeVault({ [DATA_JSON]: "{ not json" });

    const result = await call(vaultPath, { exercise: "Squat" });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      `Can't read the plugin settings at ${join(vaultPath, DATA_JSON)}`,
    );
  });
});
