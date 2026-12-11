import type { ElicitRequest, ElicitResult } from "@modelcontextprotocol/client";
import { DEFAULT_SETTINGS } from "@app/constants/defaults.constants";
import { InMemoryLogStorage } from "@app/services/data/__tests__/InMemoryLogStorage";
import { FakeVault } from "@app/services/exercise/__tests__/FakeVault";
import type { WorkoutChartsSettings } from "@app/types/WorkoutLogData";
import { readWorkoutNote } from "@app/services/notes/WorkoutNote";
import { setsBlock } from "@app/features/tables/setsBlock";
import { parseLog } from "@app/services/data/WorkoutLogCodec";
import { fakeVaultNotes } from "./fakeVaultNotes";
import { connect, type Connection } from "./mcpClient";

const HEADER =
  "date,exercise,reps,weight,volume,origine,workout,timestamp,notes,protocol,weightUnit";

const LOG = [
  HEADER,
  "2026-11-02T10:00:00.000Z,Squat,5,100,500,,Day 1,1762077600000,,,kg",
  "2026-11-02T10:05:00.000Z,Squat,5,100,500,,Day 1,1762077900000,,,kg",
  "2026-11-03T10:00:00.000Z,Bench Press,8,80,640,,Day 2,1762164000000,,,kg",
  "2026-11-04T10:00:00.000Z,Row,8,60,480,,Other,1762250400000,,,kg",
].join("\n");

const DAY_1 = "# Day 1\n\n```workout-sets\nexercise: Squat\nsets: 3\n```\n";
const DAY_2 = "# Day 2\n\n```workout-sets\nexercise: Bench Press\n```\n";

function settings(fields: Partial<WorkoutChartsSettings> = {}): WorkoutChartsSettings {
  return {
    ...DEFAULT_SETTINGS,
    exerciseFolderPath: "Exercises",
    currentProgramFolder: "Workouts",
    programArchiveFolder: "Archive",
    ...fields,
  };
}

interface PlanOut {
  problem?: string;
  sourceFolder: string;
  archiveFolder: string;
  notes: Array<{ path: string; name: string; id?: string; destination: string; sessions: number }>;
  skipped: Array<{ path: string; reason: string }>;
  indexNotes: Array<{ kind: string; path: string; text: string }>;
  legacySets: number;
  days: Array<{
    name: string;
    path: string;
    errors: string[];
    problems: Array<{ errors: string[]; warnings: Array<{ kind: string }> }>;
  }>;
  token: string;
}

interface Output {
  status: string;
  applicable?: boolean;
  plan?: PlanOut;
  archiveFolder?: string;
  moved?: string[];
  created?: string[];
  failedAt?: string;
  error?: string;
}

const PUSH_DAY = {
  name: "Push",
  blocks: [
    { type: "workout-sets", params: { exercise: "Bench Press", sets: 4 } },
    { type: "workout-timer", params: { type: "countdown", duration: 90 } },
    { type: "workout-session" },
  ],
};

describe("start_new_program", () => {
  let connection: Connection | undefined;
  afterEach(async () => {
    await connection?.close();
    connection = undefined;
  });

  async function serve(
    options: {
      fields?: Partial<WorkoutChartsSettings>;
      answerForm?: (params: ElicitRequest["params"]) => ElicitResult;
      era?: "modern" | "legacy";
      setup?: (vault: FakeVault) => void;
    } = {},
  ) {
    const storage = new InMemoryLogStorage(LOG);
    const vault = new FakeVault();
    vault.folderAt("Workouts");
    vault.folderAt("Archive");
    vault.note("Workouts/Day 1.md", DAY_1);
    vault.note("Workouts/Day 2.md", DAY_2, { id: "d2" });
    vault.note("Workouts/Readme.md", "Just text");
    options.setup?.(vault);
    const config = settings(options.fields);
    connection = await connect(
      async () => ({
        storage,
        library: vault.app,
        notes: fakeVaultNotes(vault),
        settings: config,
        writer: { app: vault.app as never, storage },
      }),
      { answerForm: options.answerForm, era: options.era },
    );
    return { client: connection.client, storage, vault, elicitations: connection.elicitations };
  }

  async function call(client: Connection["client"], args: Record<string, unknown>) {
    const result = await client.callTool({ name: "start_new_program", arguments: args });
    expect(result.isError).toBeFalsy();
    const text = (result.content as Array<{ type: string; text: string }>)
      .map((c) => c.text)
      .join("\n");
    return { out: result.structuredContent as unknown as Output, text };
  }

  /** What the tests compare to say "nothing changed" */
  function snapshot(vault: FakeVault, storage: InMemoryLogStorage) {
    return {
      paths: vault.paths(),
      contents: vault.paths().map((p) => vault.content(p)),
      frontmatter: vault.paths().map((p) => vault.frontmatter(p)),
      log: storage.content,
      backups: storage.backups.length,
    };
  }

  it("is listed by tools/list and the server answers server/discover (S6)", async () => {
    const { client } = await serve();
    expect((await client.discover()).capabilities.tools).toBeDefined();
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "start_new_program");
    expect(tool).toBeDefined();
    expect(tool?.outputSchema).toBeDefined();
    expect(tool?.annotations?.readOnlyHint).toBe(false);
  });

  it("first call: returns the preview and changes nothing (S2, S3)", async () => {
    const { client, vault, storage, elicitations } = await serve({
      fields: { programIndexNote: "Workouts/Index", writeProgramIndex: true },
    });
    const before = snapshot(vault, storage);

    const { out, text } = await call(client, { archiveName: "Block A", days: [PUSH_DAY] });

    expect(out.status).toBe("preview");
    expect(out.applicable).toBe(true);
    const plan = out.plan as PlanOut;
    expect(plan.archiveFolder).toBe("Archive/Block A");
    expect(plan.notes.map((n) => [n.path, n.destination, n.id, n.sessions])).toEqual([
      ["Workouts/Day 1.md", "Archive/Block A/Day 1.md", undefined, 1],
      ["Workouts/Day 2.md", "Archive/Block A/Day 2.md", "d2", 1],
    ]);
    expect(plan.skipped).toEqual([{ path: "Workouts/Readme.md", reason: "noBlocks" }]);
    expect(plan.legacySets).toBe(3);
    expect(plan.days.map((d) => [d.name, d.path, d.errors])).toEqual([
      ["Push", "Workouts/Push.md", []],
    ]);
    expect(plan.indexNotes.map((i) => [i.kind, i.path])).toEqual([
      ["archive", "Archive/Block A/Block A.md"],
      ["current", "Workouts/Index.md"],
    ]);
    expect(plan.token).toMatch(/^[0-9a-z]{7,}$/);

    expect(text).toContain("nothing has changed");
    expect(text).toContain("Workouts/Day 1.md → Archive/Block A/Day 1.md");
    expect(text).toContain("Workouts/Push.md");
    expect(text).toContain("workout-sets (Bench Press)");
    expect(text).toContain("3 sets");
    expect(text).toContain("Archive/Block A/Block A.md");
    expect(text).toContain("Workouts/Readme.md");
    expect(text).toContain(plan.token);

    expect(elicitations).toHaveLength(0);
    expect(snapshot(vault, storage)).toEqual(before);
  });

  it("a second call with the preview's token applies exactly that plan (S2, S4, S1)", async () => {
    const { client, vault, storage } = await serve();
    const { out: preview } = await call(client, { archiveName: "Block A", days: [PUSH_DAY] });

    const { out, text } = await call(client, {
      archiveName: "Block A",
      days: [PUSH_DAY],
      token: preview.plan?.token,
    });

    expect(out.status).toBe("done");
    expect(out.archiveFolder).toBe("Archive/Block A");
    expect(out.moved).toEqual(["Workouts/Day 1.md", "Workouts/Day 2.md"]);
    expect(out.created).toEqual(["Workouts/Push.md"]);
    expect(vault.paths()).toEqual([
      "Archive/Block A/Day 1.md",
      "Archive/Block A/Day 2.md",
      "Workouts/Push.md",
      "Workouts/Readme.md",
    ]);
    // Day 1 received an id, its legacy sets received it, after one backup of the log
    const id = vault.frontmatter("Archive/Block A/Day 1.md")?.id as string;
    expect(id).toBeTruthy();
    expect(storage.backups).toEqual([LOG]);
    const rows = parseLog(storage.content ?? "").entries;
    expect(rows.map((r) => [r.workout, r.workoutId])).toEqual([
      ["Day 1", id],
      ["Day 1", id],
      ["Day 2", "d2"],
      ["Other", undefined],
    ]);
    // The new day's note, written by the plan with its schemas
    const note = readWorkoutNote(vault.content("Workouts/Push.md") ?? "");
    expect(note.blocks.map((b) => b.type)).toEqual([
      "workout-sets",
      "workout-timer",
      "workout-session",
    ]);
    expect(setsBlock.parse(note.blocks[0].body).params).toMatchObject({
      exercise: "Bench Press",
      sets: 4,
    });
    expect(text).toContain("Archive/Block A");
    expect(text).toContain("Workouts/Push.md");
  });

  it("a stale or wrong token changes nothing and says why (S5)", async () => {
    const { client, vault, storage } = await serve();
    const { out: preview } = await call(client, { archiveName: "Block A" });

    const wrong = await call(client, { archiveName: "Block A", token: "nope" });
    expect(wrong.out.status).toBe("stale");
    expect(wrong.text).toContain("nothing was changed");

    vault.note("Workouts/Day 3.md", "```workout-sets\nexercise: Row\n```\n");
    const before = snapshot(vault, storage);
    const stale = await call(client, { archiveName: "Block A", token: preview.plan?.token });

    expect(stale.out.status).toBe("stale");
    expect(stale.out.plan?.notes.map((n) => n.path)).toContain("Workouts/Day 3.md");
    expect(stale.out.plan?.token).not.toBe(preview.plan?.token);
    expect(stale.text).toContain("changed since the preview");
    expect(stale.text).toContain(stale.out.plan?.token);
    expect(snapshot(vault, storage)).toEqual(before);
  });

  it("other inputs than the preview's make its token stale (S5)", async () => {
    const { client, vault, storage } = await serve();
    const before = snapshot(vault, storage);
    const { out: preview } = await call(client, { archiveName: "Block A" });

    const { out } = await call(client, { archiveName: "Block B", token: preview.plan?.token });

    expect(out.status).toBe("stale");
    expect(snapshot(vault, storage)).toEqual(before);
  });

  describe("confirmation through a form (S2, S4)", () => {
    it("asks once and applies the previewed plan when accepted", async () => {
      const { client, vault, elicitations } = await serve({
        answerForm: (params) => {
          const schema = (params as { requestedSchema: { properties: Record<string, { oneOf: Array<{ const: string }> }> } })
            .requestedSchema;
          return { action: "accept", content: { confirm: schema.properties.confirm.oneOf[0].const } };
        },
      });

      const { out, text } = await call(client, { archiveName: "Block A", days: [PUSH_DAY] });

      expect(elicitations).toHaveLength(1);
      expect((elicitations[0] as { message: string }).message).toContain(
        "Workouts/Day 1.md → Archive/Block A/Day 1.md",
      );
      expect(out.status).toBe("done");
      expect(out.moved).toEqual(["Workouts/Day 1.md", "Workouts/Day 2.md"]);
      expect(vault.paths()).toContain("Workouts/Push.md");
      expect(text).toContain("Started the new program");
    });

    it.each([
      ["decline", "declined"],
      ["cancel", "cancelled"],
    ] as const)("changes nothing when the form answer is %s", async (action, status) => {
      const { client, vault, storage, elicitations } = await serve({
        answerForm: () => ({ action }),
      });
      const before = snapshot(vault, storage);

      const { out, text } = await call(client, { archiveName: "Block A", days: [PUSH_DAY] });

      expect(elicitations).toHaveLength(1);
      expect(out.status).toBe(status);
      expect(out.plan?.notes).toHaveLength(2);
      expect(text).toContain("Nothing was changed");
      expect(snapshot(vault, storage)).toEqual(before);
    });

    it("refuses a plan that changed while the form was open", async () => {
      let vaultRef: FakeVault | undefined;
      const { client, vault, storage } = await serve({
        setup: (v) => (vaultRef = v),
        answerForm: (params) => {
          vaultRef?.note("Workouts/Day 3.md", "```workout-sets\nexercise: Row\n```\n");
          const schema = (params as { requestedSchema: { properties: Record<string, { oneOf: Array<{ const: string }> }> } })
            .requestedSchema;
          return { action: "accept", content: { confirm: schema.properties.confirm.oneOf[0].const } };
        },
      });

      const { out, text } = await call(client, { archiveName: "Block A" });

      expect(out.status).toBe("stale");
      expect(text).toContain("nothing was changed");
      expect(vault.paths()).toEqual([
        "Workouts/Day 1.md",
        "Workouts/Day 2.md",
        "Workouts/Day 3.md",
        "Workouts/Readme.md",
      ]);
      expect(storage.backups).toHaveLength(0);
    });

    it("asks a 2025-era client through elicitation/create too", async () => {
      const { client, vault, elicitations } = await serve({
        era: "legacy",
        answerForm: (params) => {
          const schema = (params as { requestedSchema: { properties: Record<string, { oneOf: Array<{ const: string }> }> } })
            .requestedSchema;
          return { action: "accept", content: { confirm: schema.properties.confirm.oneOf[0].const } };
        },
      });

      const { out } = await call(client, { archiveName: "Block A" });

      expect(elicitations).toHaveLength(1);
      expect(out.status).toBe("done");
      expect(vault.paths()).toContain("Archive/Block A/Day 1.md");
    });
  });

  describe("days (S8)", () => {
    it("reports day errors and block problems, never asks, and never applies such a plan", async () => {
      const { client, vault, storage, elicitations } = await serve({
        answerForm: () => ({ action: "accept", content: {} }),
      });
      const before = snapshot(vault, storage);
      const days = [
        { name: "Push", blocks: [{ type: "workout-sets", params: { exercise: "Bench Press", sets: "many" } }] },
        { name: "push", blocks: [] },
        { name: "Readme", blocks: [{ type: "workout-timer", params: { preset: "Gone" } }] },
      ];

      const { out, text } = await call(client, { archiveName: "Block A", days });

      expect(out.status).toBe("preview");
      expect(out.applicable).toBe(false);
      const plan = out.plan as PlanOut;
      expect(plan.days[0].problems[0].errors.length).toBeGreaterThan(0);
      expect(plan.days[1].errors).toEqual(["duplicateName"]);
      expect(plan.days[2].errors).toEqual(["nameTaken"]);
      expect(plan.days[2].problems[0].warnings).toEqual([{ kind: "missingPreset", preset: "Gone" }]);
      expect(elicitations).toHaveLength(0);
      expect(text).toContain("can't be applied");
      expect(text).toContain("another day has the same name");

      const applied = await call(client, { archiveName: "Block A", days, token: plan.token });
      expect(applied.out.status).toBe("invalid");
      expect(snapshot(vault, storage)).toEqual(before);
    });

    it("reports a problem with the current-program folder and never applies", async () => {
      const { client, vault, storage } = await serve({ fields: { currentProgramFolder: "" } });
      const before = snapshot(vault, storage);

      const { out, text } = await call(client, {});
      expect(out.plan?.problem).toBe("noCurrentFolder");
      expect(out.applicable).toBe(false);
      expect(text).toContain("current-program folder");

      const applied = await call(client, { token: out.plan?.token });
      expect(applied.out.status).toBe("nothing");
      expect(snapshot(vault, storage)).toEqual(before);
    });
  });

  it("a failed apply says what moved and was created, and the failing step (S9)", async () => {
    const { client, vault } = await serve();
    const rename = vault.app.fileManager.renameFile;
    vault.app.fileManager.renameFile = async (file, path) => {
      if (file.path === "Workouts/Day 2.md") throw new Error("disk full");
      return rename(file, path);
    };
    const { out: preview } = await call(client, { archiveName: "Block A", days: [PUSH_DAY] });

    const { out, text } = await call(client, {
      archiveName: "Block A",
      days: [PUSH_DAY],
      token: preview.plan?.token,
    });

    expect(out).toMatchObject({
      status: "failed",
      archiveFolder: "Archive/Block A",
      moved: ["Workouts/Day 1.md"],
      created: [],
      failedAt: "Workouts/Day 2.md",
      error: "disk full",
    });
    expect(text).toContain("Workouts/Day 2.md");
    expect(text).toContain("disk full");
    expect(text).toContain("Workouts/Day 1.md");
    expect(text).toContain("Nothing was retried");
  });

  it("says the vault can't be written when it has no writer", async () => {
    const vault = new FakeVault();
    connection = await connect(async () => ({
      storage: new InMemoryLogStorage(LOG),
      library: vault.app,
      notes: fakeVaultNotes(vault),
      settings: settings(),
    }));
    const result = await connection.client.callTool({ name: "start_new_program", arguments: {} });
    expect(result.isError).toBe(true);
  });
});
