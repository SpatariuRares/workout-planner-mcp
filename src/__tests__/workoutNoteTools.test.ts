import { DEFAULT_SETTINGS } from "@app/constants/defaults.constants";
import { readSessionPlan } from "@app/features/session/business/sessionPlan";
import { InMemoryLogStorage } from "@app/services/data/__tests__/InMemoryLogStorage";
import { WorkoutLogFile } from "@app/services/data/WorkoutLogFile";
import { WorkoutEventBus } from "@app/services/events/WorkoutEventBus";
import { FakeVault } from "@app/services/exercise/__tests__/FakeVault";
import { generateWorkoutContent } from "@app/services/examples/exampleContentGenerator";
import { TrainingHistory } from "@app/services/history/TrainingHistory";
import type { WorkoutChartsSettings } from "@app/types/WorkoutLogData";
import { fakeVaultNotes } from "./fakeVaultNotes";
import { connect, type Connection } from "./mcpClient";

const HEADER =
  "date,exercise,reps,weight,volume,origine,workout,timestamp,notes,protocol,weightUnit";

const SUPERSET_NOTE = `## Chest

\`\`\`workout-timer
type: countdown
duration: 90
\`\`\`

\`\`\`workout-sets
id: bench-1
exercise: Bench Press
sets: 4
warmups: 2
targetReps: 8
targetWeight: 80
\`\`\`

## Arms

\`\`\`workout-sets
id: arms-ss
exercises: [Curl, Pushdown]
sets: 3
restBetween: 15
rest: 60
\`\`\`

## Finisher

\`\`\`workout-sets
exercise: Plank
rest: 0
\`\`\`
`;

describe("workout note tools", () => {
  let connection: Connection | undefined;
  afterEach(async () => {
    await connection?.close();
    connection = undefined;
  });

  async function serve(
    csv: string | null,
    notes: Record<string, string>,
    fields: Partial<WorkoutChartsSettings> = {},
  ) {
    const storage = new InMemoryLogStorage(csv);
    const vault = new FakeVault();
    for (const [path, content] of Object.entries(notes)) {
      await vault.app.vault.create(path, content);
    }
    const settings = { ...DEFAULT_SETTINGS, exerciseFolderPath: "Exercises", ...fields };
    connection = await connect(async () => ({
      storage,
      library: vault.app,
      notes: fakeVaultNotes(vault),
      settings,
    }));
    return { client: connection.client, storage, vault, settings };
  }

  function snapshot(storage: InMemoryLogStorage, vault: FakeVault) {
    return {
      log: storage.content,
      backups: [...storage.backups],
      files: vault.paths().map((p) => [p, vault.frontmatter(p), vault.content(p)]),
    };
  }

  it("lists session_plan and current_week as read-only tools with output schemas", async () => {
    const { client } = await serve(null, {});

    const { tools } = await client.listTools();
    for (const name of ["session_plan", "current_week"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.outputSchema).toBeDefined();
      expect(tool?.annotations?.readOnlyHint).toBe(true);
    }
  });

  describe("session_plan", () => {
    async function sessionPlan(client: Connection["client"], workout: string) {
      const result = await client.callTool({ name: "session_plan", arguments: { workout } });
      expect(result.isError).toBeFalsy();
      return result.structuredContent as {
        workout: string;
        path: string;
        steps: Array<Record<string, unknown>>;
      };
    }

    it("gives the example workout note's steps as readSessionPlan reads them", async () => {
      const content = generateWorkoutContent();
      const { client } = await serve(null, { "Workouts/Lower Body A.md": content });

      const plan = await sessionPlan(client, "Lower Body A");

      const expected = readSessionPlan(content);
      expect(expected.length).toBeGreaterThan(0);
      expect(plan.workout).toBe("Lower Body A");
      expect(plan.path).toBe("Workouts/Lower Body A.md");
      expect(plan.steps.map((s) => s.exercise)).toEqual(expected.map((s) => s.exercise));
      expect(plan.steps.map((s) => s.sets)).toEqual(expected.map((s) => s.sets));
      expect(plan.steps.map((s) => s.rest)).toEqual(expected.map((s) => s.rest));
    });

    it("gives supersets, warm-ups, targets, rest and protocol of each step", async () => {
      const { client } = await serve(null, { "Plans/Push.md": SUPERSET_NOTE });

      const { steps } = await sessionPlan(client, "Plans/Push.md");

      expect(steps).toEqual([
        {
          exercise: "Bench Press",
          block: "bench-1",
          sets: 4,
          warmups: 2,
          targetReps: 8,
          targetWeight: 80,
          rest: { type: "countdown", duration: 90 },
          restSeconds: 90,
        },
        {
          exercise: "Curl + Pushdown",
          exercises: ["Curl", "Pushdown"],
          block: "arms-ss",
          sets: 3,
          restBetween: 15,
          protocol: "superset",
          rest: { type: "countdown", duration: 60 },
          restSeconds: 60,
        },
        { exercise: "Plank" },
      ]);
    });

    it("finds the note by name, by path with or without .md, ignoring case", async () => {
      const { client } = await serve(null, {
        "Plans/Push.md": SUPERSET_NOTE,
        "Archive/2023/Push.md": "## Old\n",
      });

      for (const workout of ["Push", "push", "Plans/Push", "/Plans/Push.md", "[[Push]]"]) {
        expect((await sessionPlan(client, workout)).path).toBe("Plans/Push.md");
      }
      expect((await sessionPlan(client, "Archive/2023/Push")).steps).toEqual([]);
    });

    it("finds the note of a link to a heading or a block, with or without an alias", async () => {
      const { client } = await serve(null, { "Plans/Push.md": SUPERSET_NOTE });

      for (const workout of [
        "[[Push#Chest]]",
        "[[Push#^abc123]]",
        "[[Push#Chest|today]]",
        "Plans/Push#Chest",
      ]) {
        expect((await sessionPlan(client, workout)).path).toBe("Plans/Push.md");
      }
    });

    it("gives an error naming a workout that has no note", async () => {
      const { client } = await serve(null, { "Plans/Push.md": SUPERSET_NOTE });

      const result = await client.callTool({
        name: "session_plan",
        arguments: { workout: "Leg Day" },
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("Leg Day");
    });

    it("leaves the log and the vault unchanged", async () => {
      const csv = [HEADER, "2024-01-15T10:00:00.000Z,Bench Press,8,80,640,,Push,1705312800000,,,kg"].join("\n");
      const { client, storage, vault } = await serve(csv, { "Plans/Push.md": SUPERSET_NOTE });
      const before = snapshot(storage, vault);

      await sessionPlan(client, "Push");
      await client.callTool({ name: "session_plan", arguments: { workout: "Nope" } });

      expect(snapshot(storage, vault)).toEqual(before);
    });
  });

  describe("current_week", () => {
    // Push trained in the weeks of 1 Jan, 8 Jan (twice) and 22 Jan 2024; Legs once
    const LOG = [
      HEADER,
      "2024-01-02T10:00:00.000Z,Bench Press,8,80,640,,Push,1704189600000,,,kg",
      "2024-01-08T10:00:00.000Z,Bench Press,8,80,640,,[[Push]],1704708000000,,,kg",
      "2024-01-11T10:00:00.000Z,Bench Press,8,80,640,,push,1704967200000,,,kg",
      "2024-01-09T10:00:00.000Z,Squat,5,120,600,,Legs,1704794400000,,,kg",
      "2024-01-22T10:00:00.000Z,Bench Press,8,80,640,,Push,1705917600000,,,kg",
    ].join("\n");

    async function currentWeek(client: Connection["client"], args: Record<string, unknown>) {
      const result = await client.callTool({ name: "current_week", arguments: args });
      expect(result.isError).toBeFalsy();
      return result.structuredContent as { workout: string; path: string; day: string; week: number };
    }

    it("matches TrainingHistory.programWeek for the same rows and day", async () => {
      const { client, storage, settings } = await serve(LOG, { "Plans/Push.md": SUPERSET_NOTE });
      const log = new WorkoutLogFile(storage, settings, new WorkoutEventBus());
      const history = new TrainingHistory(await log.read());
      log.destroy();

      for (const [day, week] of [
        ["2024-01-03", 1],
        ["2024-01-10", 2],
        ["2024-01-24", 3],
        ["2024-02-05", 4],
      ] as const) {
        const [y, m, d] = day.split("-").map(Number);
        expect(history.programWeek("Push", new Date(y, m - 1, d))).toBe(week);
        expect(await currentWeek(client, { workout: "Push", day })).toEqual({
          workout: "Push",
          path: "Plans/Push.md",
          day,
          week,
        });
      }
    });

    it("counts the week from today when no day is given", async () => {
      const { client } = await serve(LOG, { "Plans/Push.md": SUPERSET_NOTE });

      const { week, day } = await currentWeek(client, { workout: "Push" });

      expect(week).toBe(4);
      expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it("is week 1 with an empty log or no log file", async () => {
      const { client } = await serve(null, { "Plans/Push.md": SUPERSET_NOTE });

      expect((await currentWeek(client, { workout: "Push", day: "2024-01-10" })).week).toBe(1);
    });

    it("gives an error naming a workout that has no note", async () => {
      const { client } = await serve(LOG, { "Plans/Push.md": SUPERSET_NOTE });

      const result = await client.callTool({
        name: "current_week",
        arguments: { workout: "Leg Day" },
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("Leg Day");
    });

    it.each(["2026-02-30", "2026-13-01"])("refuses the impossible day %s", async (day) => {
      const { client } = await serve(LOG, { "Plans/Push.md": SUPERSET_NOTE });

      const result = await client.callTool({
        name: "current_week",
        arguments: { workout: "Push", day },
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(day);
    });

    it("leaves the log and the vault unchanged", async () => {
      const { client, storage, vault } = await serve(LOG, { "Plans/Push.md": SUPERSET_NOTE });
      const before = snapshot(storage, vault);

      await currentWeek(client, { workout: "Push", day: "2024-01-10" });
      await client.callTool({ name: "current_week", arguments: { workout: "Nope" } });

      expect(snapshot(storage, vault)).toEqual(before);
    });
  });
});
