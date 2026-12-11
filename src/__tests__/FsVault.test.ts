import {
  existsSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  appendFileSync,
  chmodSync,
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

describe("start_new_program on disk", () => {
  let connection: Connection | undefined;
  let vaultPath: string | undefined;
  afterEach(async () => {
    await connection?.close();
    connection = undefined;
    if (vaultPath) rmSync(vaultPath, { recursive: true, force: true });
    vaultPath = undefined;
  });

  const LOG = [
    HEADER,
    "2026-11-02T10:00:00.000Z,Squat,5,100,500,,Day 1,1762077600000,,,kg",
    "2026-11-04T10:00:00.000Z,Row,8,60,480,,Other,1762250400000,,,kg",
  ].join("\n");

  async function call(path: string, args: Record<string, unknown>) {
    connection ??= await connect(fsVault(path));
    const result = await connection.client.callTool({ name: "start_new_program", arguments: args });
    expect(result.isError).toBeFalsy();
    return result.structuredContent as {
      status: string;
      plan: { token: string };
      moved?: string[];
      created?: string[];
    };
  }

  const read = (path: string) => readFileSync(join(vaultPath as string, path), "utf8");

  it("archives the notes, rewrites links, creates the new days and backs up the log", async () => {
    vaultPath = makeVault({
      [DATA_JSON]: JSON.stringify({
        csvLogFilePath: "Log/workout_logs.csv",
        exerciseFolderPath: "Exercises",
        currentProgramFolder: "Workouts",
        programArchiveFolder: "Archive",
      }),
      "Log/workout_logs.csv": LOG,
      "Exercises/Squat.md": "---\naliases: [Back squat]\n---\n",
      "Workouts/Day 1.md": "# Day 1\n\n```workout-sets\nexercise: Squat\n```\n",
      "Home.md": "This week: [[Day 1]] and [plan](Workouts/Day%201.md)\n",
    });
    const days = [{ name: "Day 1", blocks: [{ type: "workout-sets", params: { exercise: "Back squat" } }] }];

    const preview = await call(vaultPath, { archiveName: "Block A", days });
    expect(preview.status).toBe("preview");
    expect(existsSync(join(vaultPath, "Archive"))).toBe(false);
    expect(read("Log/workout_logs.csv")).toBe(LOG);

    const done = await call(vaultPath, { archiveName: "Block A", days, token: preview.plan.token });

    expect(done.status).toBe("done");
    expect(done.moved).toEqual(["Workouts/Day 1.md"]);
    expect(done.created).toEqual(["Workouts/Day 1.md"]);
    const archived = read("Archive/Block A/Day 1.md");
    const id = /^id: (\S+)$/m.exec(archived)?.[1];
    expect(id).toBeTruthy();
    expect(archived).toContain("exercise: Squat");
    // The new Day 1 names the page, not the alias
    expect(read("Workouts/Day 1.md")).toContain("exercise: Squat");
    // Links still find the archived note, even with a new "Day 1" in Workouts
    expect(read("Home.md")).toBe(
      "This week: [[Archive/Block A/Day 1|Day 1]] and [plan](Archive/Block%20A/Day%201.md)\n",
    );
    // The legacy set received the note's id, after a backup of the log
    const log = read("Log/workout_logs.csv");
    expect(log.split("\n")[0]).toContain("workoutId");
    expect(log).toContain(`Day 1,1762077600000,,standard,${id},kg`);
    const backups = readdirSync(join(vaultPath, "Log")).filter((n) => n.includes(".backup-"));
    expect(backups).toHaveLength(1);
    expect(read(`Log/${backups[0]}`)).toBe(LOG);
  });

  it("moves nothing when a note linking to a moving note can't be written, and says so", async () => {
    vaultPath = makeVault({
      [DATA_JSON]: JSON.stringify({
        csvLogFilePath: "Log/workout_logs.csv",
        currentProgramFolder: "Workouts",
        programArchiveFolder: "Archive",
      }),
      "Log/workout_logs.csv": LOG,
      "Workouts/Day 1.md": "---\nid: day-1\n---\n```workout-sets\nexercise: Squat\n```\n",
      "Notes/Hub.md": "[[Workouts/Day 1]]\n",
    });
    const preview = await call(vaultPath, { archiveName: "Old" });
    chmodSync(join(vaultPath, "Notes/Hub.md"), 0o444);

    const out = (await call(vaultPath, { archiveName: "Old", token: preview.plan.token })) as {
      status: string;
      moved?: string[];
      failedAt?: string;
    };

    expect(out.status).toBe("failed");
    expect(out.moved).toEqual([]);
    expect(out.failedAt).toBe("Workouts/Day 1.md");
    // Nothing moved: the note and the link are where they were
    expect(existsSync(join(vaultPath, "Workouts/Day 1.md"))).toBe(true);
    expect(existsSync(join(vaultPath, "Archive/Old/Day 1.md"))).toBe(false);
    expect(read("Notes/Hub.md")).toBe("[[Workouts/Day 1]]\n");
  });
});
